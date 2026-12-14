import SwiftUI

struct MacSharedListView: View {
    let listId: String
    @Bindable var store: SharedListsStore
    @Binding var selection: MacTodoSelection?
    @Binding var isInspectorPresented: Bool

    @State private var quickAddTitle: String = ""
    @State private var isSubmittingQuickAdd: Bool = false
    @State private var showCompleted: Bool = true
    @State private var selectedCategory: String? = nil
    @State private var pendingCreateDraft: PendingMacSharedQuickAdd? = nil
    @State private var isManageSheetPresented: Bool = false
    @State private var isHelpSheetPresented: Bool = false
    @State private var localActionError: String?

    private struct PendingMacSharedQuickAdd: Equatable {
        let listId: String
        let title: String
        let categories: [String]
        let taskId: String
        let mutationId: String
        let uid: String
        let sessionId: String?
        let membershipInstanceId: String
    }

    var body: some View {
        let summary = store.lists.first(where: { $0.id == listId })
        let snapshot = store.snapshotsByListId[listId]
        let isLoading = store.loadingSnapshotIds.contains(listId) && snapshot == nil
        let tasks = (snapshot?.tasks ?? []).filter { $0.deletedAt == nil && $0.value != nil }
        let currentListCategories = TodoCategoryHelper.categoryCountsFromLists(tasks.compactMap { $0.value?.categories })
        let selectedCategoryKey = selectedCategory.map { TodoCategoryHelper.tagKey($0) }.flatMap { $0.isEmpty ? nil : $0 }
        let filteredTasks: [SharedTaskRecord] = {
            guard let categoryKey = selectedCategoryKey else { return tasks }
            return tasks.filter { task in
                TodoCategoryHelper.readTaskCategories(task.value?.categories ?? []).contains {
                    TodoCategoryHelper.tagKey($0) == categoryKey
                }
            }
        }()
        let activeTasks = filteredTasks.filter { $0.value?.isCompleted == false }
        let completedTasks = filteredTasks.filter { $0.value?.isCompleted == true }
        let membersByUid = Dictionary(
            (snapshot?.members ?? []).map { ($0.uid, $0) },
            uniquingKeysWith: { _, latest in latest }
        )

        Group {
            if isLoading {
                VStack(spacing: 12) {
                    ProgressView()
                    Text("正在加载共享清单…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if snapshot == nil {
                ContentUnavailableView {
                    Label("暂无共享清单数据", systemImage: "person.2.slash")
                } description: {
                    Text(store.lastErrorMessage ?? "请点击重新加载获取共享清单。")
                } actions: {
                    Button("重新加载") {
                        Task { await store.refreshSnapshot(listId: listId, force: true) }
                    }
                    .buttonStyle(.borderedProminent)
                }
            } else {
                VStack(spacing: 0) {
                    if !currentListCategories.isEmpty || selectedCategoryKey != nil {
                        let chipsToRender: [TodoCategoryCount] = {
                            if let selectedCategory,
                               let selectedCategoryKey,
                               !currentListCategories.contains(where: { TodoCategoryHelper.tagKey($0.label) == selectedCategoryKey })
                            {
                                return [TodoCategoryCount(label: selectedCategory, count: 0)] + currentListCategories
                            }
                            return currentListCategories
                        }()
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                macSharedCategoryChip(title: "全部", dotColor: nil, isSelected: selectedCategoryKey == nil) {
                                    selectedCategory = nil
                                }
                                ForEach(chipsToRender, id: \.label) { item in
                                    let isSelected = selectedCategoryKey == TodoCategoryHelper.tagKey(item.label)
                                    macSharedCategoryChip(
                                        title: "#\(item.label) \(item.count)",
                                        dotColor: TodoColors.categoryAccentColor(for: item.label),
                                        isSelected: isSelected
                                    ) {
                                        selectedCategory = isSelected ? nil : item.label
                                    }
                                }
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                        }
                        Divider()
                    }

                    List(selection: $selection) {
                        if let localActionError {
                            Section {
                                HStack(spacing: 8) {
                                    Image(systemName: "exclamationmark.triangle.fill")
                                        .foregroundStyle(TodoColors.overdueRed)
                                    Text(localActionError)
                                        .font(.caption)
                                    Spacer()
                                    Button("关闭") { self.localActionError = nil }
                                        .buttonStyle(.bordered)
                                        .controlSize(.small)
                                }
                                .listRowSeparator(.hidden)
                            }
                        }

                        if activeTasks.isEmpty && completedTasks.isEmpty {
                            Section {
                                if let selectedCategory {
                                    ContentUnavailableView {
                                        Label("标签「#\(selectedCategory)」下暂无待办", systemImage: "tag")
                                    } description: {
                                        Text("清除标签筛选，或在下方直接添加带该标签的共享待办。")
                                    } actions: {
                                        Button("清除标签筛选") {
                                            self.selectedCategory = nil
                                        }
                                        .buttonStyle(.bordered)
                                    }
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 36)
                                    .listRowSeparator(.hidden)
                                } else {
                                    ContentUnavailableView {
                                        Label("共享清单暂无待办", systemImage: "person.2")
                                    } description: {
                                        Text("在下方添加第一条共享待办，协作成员会同步看到。")
                                    }
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 36)
                                    .listRowSeparator(.hidden)
                                }
                            }
                        } else {
                            Section {
                                ForEach(activeTasks) { task in
                                    sharedTaskRow(task, membersByUid: membersByUid, snapshot: snapshot!)
                                }
                            }

                            if !completedTasks.isEmpty {
                                Section {
                                    if showCompleted {
                                        ForEach(completedTasks) { task in
                                            sharedTaskRow(task, membersByUid: membersByUid, snapshot: snapshot!)
                                        }
                                    }
                                } header: {
                                    Button {
                                        withAnimation(.snappy) { showCompleted.toggle() }
                                    } label: {
                                        HStack(spacing: 6) {
                                            Image(systemName: "chevron.right")
                                                .font(.caption2.weight(.semibold))
                                                .rotationEffect(.degrees(showCompleted ? 90 : 0))
                                            Text("已完成")
                                            Text("\(completedTasks.count)")
                                                .font(.caption.monospacedDigit())
                                                .foregroundStyle(.secondary)
                                            Spacer()
                                        }
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                    .listStyle(.inset)
                }
                .macBottomSafeAreaBar {
                    HStack(spacing: 10) {
                        Image(systemName: "plus.circle.fill")
                            .font(.title3)
                            .foregroundStyle(TodoColors.inboxTeal)
                        TextField("添加共享待办…", text: $quickAddTitle)
                            .textFieldStyle(.plain)
                            .disabled(isSubmittingQuickAdd)
                            .onSubmit {
                                Task { await submitQuickAdd() }
                            }
                        if let selectedCategory {
                            HStack(spacing: 4) {
                                Circle()
                                    .fill(TodoColors.categoryAccentColor(for: selectedCategory))
                                    .frame(width: 6, height: 6)
                                Text("#\(selectedCategory)")
                                    .font(.caption2.weight(.medium))
                                    .lineLimit(1)
                            }
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(TodoColors.accent.opacity(0.14), in: Capsule())
                            .foregroundStyle(TodoColors.accent)
                        }
                        if !quickAddTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Button("添加") {
                                Task { await submitQuickAdd() }
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                            .disabled(isSubmittingQuickAdd)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .macGlassSurface(cornerRadius: 12)
                    .padding(.horizontal, 14)
                    .padding(.bottom, 10)
                }
            }
        }
        .navigationTitle(snapshot?.list.title ?? summary?.title ?? "共享项目清单")
        .navigationSubtitle(snapshot.map { "\($0.members.filter(\.active).count) 位成员 · \(activeTasks.count) 项未完成" } ?? "")
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                Button {
                    isHelpSheetPresented = true
                } label: {
                    Label("协作说明", systemImage: "questionmark.circle")
                }

                if snapshot != nil {
                    Button {
                        isManageSheetPresented = true
                    } label: {
                        Label("分享与成员", systemImage: "person.badge.plus")
                    }
                }

                Button {
                    Task { await store.refreshSnapshot(listId: listId, force: true) }
                } label: {
                    Label("刷新", systemImage: "arrow.clockwise")
                }

                Button {
                    isInspectorPresented.toggle()
                } label: {
                    Label("详情栏", systemImage: "sidebar.right")
                }
            }
        }
        .task(id: listId) {
            selectedCategory = nil
            pendingCreateDraft = nil
            await store.refreshSnapshot(listId: listId, force: false)
        }
        .onChange(of: store.activeUid) { _, _ in
            selectedCategory = nil
            pendingCreateDraft = nil
        }
        .onChange(of: store.activeSessionId) { _, _ in
            selectedCategory = nil
            pendingCreateDraft = nil
        }
        .sheet(isPresented: $isManageSheetPresented) {
            if let snapshot = store.snapshotsByListId[listId] ?? snapshot {
                MacShareManageSheet(
                    listId: listId,
                    snapshot: snapshot,
                    store: store,
                    onDissolvedOrLeft: {
                        isManageSheetPresented = false
                    }
                )
            }
        }
        .sheet(isPresented: $isHelpSheetPresented) {
            MacSharedHelpSheet()
        }
    }

    @ViewBuilder
    private func sharedTaskRow(
        _ task: SharedTaskRecord,
        membersByUid: [String: SharedListMember],
        snapshot: SharedListSnapshot
    ) -> some View {
        let value = task.value
        let isCompleted = value?.isCompleted ?? false
        let isImportant = value?.isImportant ?? false
        let assigneeMember = value?.assigneeUid.flatMap { uid in
            (uid: uid, name: {
                let member = membersByUid[uid]
                let display = member?.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
                return (display?.isEmpty == false) ? display! : String(uid.prefix(8))
            }())
        }

        HStack(spacing: 10) {
            Button {
                Task { await toggleComplete(task) }
            } label: {
                Image(systemName: isCompleted ? "checkmark.circle.fill" : "circle")
                    .font(.title3)
                    .foregroundStyle(isCompleted ? TodoColors.inboxTeal : .secondary)
            }
            .buttonStyle(.borderless)

            VStack(alignment: .leading, spacing: 3) {
                Text(value?.title ?? "")
                    .strikethrough(isCompleted)
                    .foregroundStyle(isCompleted ? .secondary : .primary)
                    .lineLimit(2)

                let taskCategories = TodoCategoryHelper.readTaskCategories(value?.categories ?? [])
                HStack(spacing: 8) {
                    if let dueKey = value?.dueDateKey,
                       let due = TodoDateUtils.formatDueDisplay(dueKey)
                    {
                        Label(due.label, systemImage: "calendar")
                            .foregroundStyle(due.tone == .overdue ? TodoColors.overdueRed : .secondary)
                    }
                    if let assigneeMember {
                        HStack(spacing: 4) {
                            MacSharedMemberAvatar(
                                displayName: assigneeMember.name,
                                uid: assigneeMember.uid,
                                size: 15
                            )
                            Text(assigneeMember.name)
                        }
                    }
                    if let items = value?.checklistItems, !items.isEmpty {
                        let done = items.count { $0.isChecked }
                        Label("\(done)/\(items.count)", systemImage: "checklist")
                    }
                    ForEach(Array(taskCategories.prefix(3)), id: \.self) { tag in
                        Button {
                            let same = selectedCategory != nil
                                && TodoCategoryHelper.tagKey(selectedCategory!) == TodoCategoryHelper.tagKey(tag)
                            selectedCategory = same ? nil : tag
                        } label: {
                            HStack(spacing: 4) {
                                Circle()
                                    .fill(TodoColors.categoryAccentColor(for: tag))
                                    .frame(width: 6, height: 6)
                                Text("#\(tag)")
                                    .font(.caption2.weight(.medium))
                            }
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Color.secondary.opacity(0.12), in: Capsule())
                            .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                    if taskCategories.count > 3 {
                        Text("+\(taskCategories.count - 3)")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }

            Spacer(minLength: 4)

            Button {
                Task { await toggleImportant(task) }
            } label: {
                Image(systemName: isImportant ? "star.fill" : "star")
                    .foregroundStyle(isImportant ? TodoColors.importantAmber : .secondary)
            }
            .buttonStyle(.borderless)
        }
        .padding(.vertical, 3)
        .tag(MacTodoSelection.sharedTask(listId: snapshot.list.id, taskId: task.id))
    }

    @ViewBuilder
    private func macSharedCategoryChip(title: String, dotColor: Color?, isSelected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let dotColor {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 7, height: 7)
                }
                Text(title)
                    .font(.caption.weight(isSelected ? .semibold : .regular))
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(
                isSelected ? TodoColors.accent.opacity(0.16) : Color.secondary.opacity(0.12),
                in: Capsule()
            )
            .foregroundStyle(isSelected ? TodoColors.accent : .primary)
        }
        .buttonStyle(.plain)
    }

    private func submitQuickAdd() async {
        let trimmed = quickAddTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !isSubmittingQuickAdd, let uid = store.activeUid else { return }
        let membershipInstanceId = store.lists.first(where: { $0.id == listId })?.membershipInstanceId ?? ""
        let sessionId = store.activeSessionId

        let candidate: PendingMacSharedQuickAdd
        if let existing = pendingCreateDraft,
           existing.listId == listId,
           existing.title == trimmed,
           existing.uid == uid,
           existing.sessionId == sessionId,
           existing.membershipInstanceId == membershipInstanceId
        {
            candidate = existing
        } else {
            let initialCats = selectedCategory.map {
                TodoCategoryHelper.normalize([$0], maxItems: TodoCategoryHelper.maxCount, maxCodePoints: TodoCategoryHelper.maxLength)
            } ?? []
            candidate = PendingMacSharedQuickAdd(
                listId: listId,
                title: trimmed,
                categories: initialCats,
                taskId: UUID().uuidString.lowercased(),
                mutationId: UUID().uuidString.lowercased(),
                uid: uid,
                sessionId: sessionId,
                membershipInstanceId: membershipInstanceId
            )
            pendingCreateDraft = candidate
        }

        let value = SharedTaskValue(
            title: String(trimmed.prefix(500)),
            status: "notStarted",
            importance: "normal",
            categories: candidate.categories.isEmpty ? nil : candidate.categories
        )
        if SharedCopyProjection.exceedsPayloadLimit(value) {
            localActionError = "待办内容超过 32 KB 上限"
            return
        }

        isSubmittingQuickAdd = true
        defer { isSubmittingQuickAdd = false }
        do {
            _ = try await store.mutateTask(
                listId: listId,
                taskId: candidate.taskId,
                expectedVersion: 0,
                value: value,
                mutationId: candidate.mutationId,
                expectedUid: candidate.uid,
                expectedSessionId: candidate.sessionId
            )
            TodoFeedbackEngine.shared.playLightTap()
            if pendingCreateDraft == candidate {
                pendingCreateDraft = nil
                quickAddTitle = ""
            }
            selection = .sharedTask(listId: listId, taskId: candidate.taskId)
        } catch {
            localActionError = error.localizedDescription
        }
    }

    private func toggleComplete(_ task: SharedTaskRecord) async {
        guard var value = task.value else { return }
        let nextCompleted = !value.isCompleted
        value.status = nextCompleted ? "completed" : "notStarted"
        do {
            _ = try await store.mutateTask(
                listId: listId,
                taskId: task.id,
                expectedVersion: task.version,
                value: value,
                allowVersionConflictQuickRetry: true
            )
            if nextCompleted {
                TodoFeedbackEngine.shared.playTaskCompleted()
            } else {
                TodoFeedbackEngine.shared.playTaskUncompleted()
            }
        } catch {
            localActionError = error.localizedDescription
        }
    }

    private func toggleImportant(_ task: SharedTaskRecord) async {
        guard var value = task.value else { return }
        value.importance = value.isImportant ? "normal" : "high"
        do {
            _ = try await store.mutateTask(
                listId: listId,
                taskId: task.id,
                expectedVersion: task.version,
                value: value,
                allowVersionConflictQuickRetry: true
            )
            TodoFeedbackEngine.shared.playLightTap()
        } catch {
            localActionError = error.localizedDescription
        }
    }
}

struct MacSharedTaskInspectorView: View {
    let listId: String
    let task: SharedTaskRecord
    let snapshot: SharedListSnapshot
    @Bindable var store: SharedListsStore
    let onDeleted: () -> Void

    @Environment(\.openURL) private var openURL

    @State private var titleDraft: String = ""
    @State private var titleDirty: Bool = false
    @State private var originalStatus: String = "notStarted"
    @State private var isCompletedDraft: Bool = false
    @State private var didEditStatus: Bool = false
    @State private var importanceDraft: String = "normal"
    @State private var importanceDirty: Bool = false
    @State private var originalDueDateTime: SharedTaskDueDate? = nil
    @State private var hasDueDateDraft: Bool = false
    @State private var dueDateDraft: Date = Date()
    @State private var didEditDueDate: Bool = false
    @State private var assigneeUidDraft: String = ""
    @State private var assigneeDirty: Bool = false
    @State private var categoriesDraft: [String] = []
    @State private var categoriesDirty: Bool = false
    @State private var newCategoryText: String = ""
    @State private var noteDraft: String = ""
    @State private var noteDirty: Bool = false
    @State private var checklistDraft: [SharedChecklistItem] = []
    @State private var checklistDirty: Bool = false
    @State private var newStepTitle: String = ""
    @State private var newLinkUrl: String = ""
    @State private var newLinkLabel: String = ""
    @State private var linkedResourcesDraft: [SharedLinkedResource] = []
    @State private var linksDirty: Bool = false
    @State private var isSaving: Bool = false
    @State private var isConfirmingDelete: Bool = false
    @State private var errorMessage: String?

    var body: some View {
        let activeMembers = snapshot.members.filter(\.active)
        let canDelete = snapshot.list.role == .owner || task.createdByUid == store.activeUid
        let conflict = (store.conflictState?.listId == listId && store.conflictState?.taskId == task.id)
            ? store.conflictState
            : nil

        Form {
            if let conflict {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Label("检测到版本冲突", systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(TodoColors.overdueRed)
                            .font(.subheadline.weight(.semibold))
                        Text(conflict.message)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Button("加载云端最新版本") {
                            store.clearConflict()
                            syncFromTask(force: true)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                }
            }

            if let errorMessage {
                Section {
                    Text(errorMessage)
                        .font(.caption)
                        .foregroundStyle(TodoColors.overdueRed)
                }
            }

            Section("基本信息") {
                TextField("标题", text: Binding(
                    get: { titleDraft },
                    set: {
                        titleDraft = $0
                        titleDirty = true
                    }
                ), axis: .vertical)
                .font(.headline)

                Toggle("已完成", isOn: Binding(
                    get: { isCompletedDraft },
                    set: {
                        isCompletedDraft = $0
                        didEditStatus = true
                    }
                ))
                Toggle("标为重要", isOn: Binding(
                    get: { importanceDraft == "high" },
                    set: {
                        importanceDraft = $0 ? "high" : "normal"
                        importanceDirty = true
                    }
                ))

                Picker("负责人", selection: Binding(
                    get: { assigneeUidDraft },
                    set: {
                        assigneeUidDraft = $0
                        assigneeDirty = true
                    }
                )) {
                    Text("未指派").tag("")
                    ForEach(activeMembers) { member in
                        let name = member.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
                        Text((name?.isEmpty == false) ? name! : member.uid).tag(member.uid)
                    }
                }

                Toggle("设置截止日期", isOn: Binding(
                    get: { hasDueDateDraft },
                    set: {
                        hasDueDateDraft = $0
                        didEditDueDate = true
                    }
                ))
                if hasDueDateDraft {
                    DatePicker("截止日期", selection: Binding(
                        get: { dueDateDraft },
                        set: {
                            dueDateDraft = $0
                            didEditDueDate = true
                        }
                    ), displayedComponents: .date)
                }
            }

            let existingCategoryKeys = Set(categoriesDraft.map { TodoCategoryHelper.tagKey($0) })
            let categorySuggestions: [String] = {
                var seen = existingCategoryKeys
                var list: [String] = []
                let listCats = TodoCategoryHelper.categoryCountsFromLists(
                    snapshot.tasks.filter { $0.deletedAt == nil }.compactMap { $0.value?.categories }
                ).map(\.label)
                for tag in listCats + TodoCategoryHelper.presets {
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

            Section("标签（\(categoriesDraft.count)/\(TodoCategoryHelper.maxCount)）") {
                if !categoriesDraft.isEmpty {
                    FlowLayout(spacing: 6, lineSpacing: 6) {
                        ForEach(categoriesDraft, id: \.self) { tag in
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(TodoColors.categoryAccentColor(for: tag))
                                    .frame(width: 7, height: 7)
                                Text("#\(tag)")
                                    .font(.caption.weight(.medium))
                                Button {
                                    let key = TodoCategoryHelper.tagKey(tag)
                                    let next = categoriesDraft.filter { TodoCategoryHelper.tagKey($0) != key }
                                    guard next != categoriesDraft else { return }
                                    categoriesDraft = next
                                    categoriesDirty = true
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.caption2)
                                }
                                .buttonStyle(.plain)
                            }
                            .foregroundStyle(.primary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(Color.secondary.opacity(0.14), in: Capsule())
                        }
                    }
                }

                HStack(spacing: 8) {
                    TextField(
                        categoriesDraft.count >= TodoCategoryHelper.maxCount
                            ? "已达 \(TodoCategoryHelper.maxCount) 个标签上限"
                            : "添加标签（如 工作 / 红色类别）",
                        text: $newCategoryText
                    )
                    .disabled(categoriesDraft.count >= TodoCategoryHelper.maxCount)
                    .onSubmit {
                        addSharedCategory(newCategoryText)
                    }

                    let canAdd = !newCategoryText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        && categoriesDraft.count < TodoCategoryHelper.maxCount
                    if canAdd {
                        Button("添加") {
                            addSharedCategory(newCategoryText)
                        }
                        .controlSize(.small)
                    }
                }

                if !categorySuggestions.isEmpty && categoriesDraft.count < TodoCategoryHelper.maxCount {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(categorySuggestions, id: \.self) { tag in
                                Button {
                                    addSharedCategory(tag, fromSuggestion: true)
                                } label: {
                                    HStack(spacing: 4) {
                                        Circle()
                                            .fill(TodoColors.categoryAccentColor(for: tag))
                                            .frame(width: 6, height: 6)
                                        Text("+ \(tag)")
                                            .font(.caption)
                                    }
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                        }
                    }
                }
            }

            Section("子步骤") {
                ForEach($checklistDraft) { $item in
                    HStack(spacing: 8) {
                        Button {
                            item.isChecked.toggle()
                            checklistDirty = true
                        } label: {
                            Image(systemName: item.isChecked ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(item.isChecked ? TodoColors.todayGreen : .secondary)
                        }
                        .buttonStyle(.borderless)
                        TextField("子步骤", text: Binding(
                            get: { item.displayName },
                            set: {
                                item.displayName = $0
                                checklistDirty = true
                            }
                        ))
                        Button {
                            checklistDraft.removeAll { $0.id == item.id }
                            checklistDirty = true
                        } label: {
                            Image(systemName: "trash")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.borderless)
                    }
                }

                HStack {
                    TextField("添加子步骤…", text: $newStepTitle)
                        .onSubmit { addStep() }
                    if !newStepTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Button("添加") { addStep() }
                            .controlSize(.small)
                    }
                }
            }

            Section("纯文本备注") {
                TextEditor(text: Binding(
                    get: { noteDraft },
                    set: {
                        noteDraft = $0
                        noteDirty = true
                    }
                ))
                .frame(minHeight: 84)
            }

            Section("参考链接") {
                ForEach(linkedResourcesDraft) { link in
                    HStack {
                        if let url = link.safeHttpURL {
                            Button(link.displayName ?? url.absoluteString) {
                                openURL(url)
                            }
                            .buttonStyle(.link)
                            .lineLimit(1)
                        } else {
                            Text(link.webUrl)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button {
                            linkedResourcesDraft.removeAll { $0.identity == link.identity }
                            linksDirty = true
                        } label: {
                            Image(systemName: "trash")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.borderless)
                    }
                }

                VStack(alignment: .leading, spacing: 6) {
                    TextField("https://...", text: $newLinkUrl)
                    HStack {
                        TextField("显示名称（可选）", text: $newLinkLabel)
                        Button("添加链接") { addLink() }
                            .controlSize(.small)
                            .disabled(SharedInviteTokenParser.safeHttpURL(newLinkUrl) == nil)
                    }
                }
            }

            Section {
                Button {
                    Task { await saveChanges() }
                } label: {
                    if isSaving {
                        ProgressView().controlSize(.small)
                    } else {
                        Text("保存修改")
                            .frame(maxWidth: .infinity)
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(isSaving || titleDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                if canDelete {
                    Button("删除共享待办", role: .destructive) {
                        isConfirmingDelete = true
                    }
                    .disabled(isSaving)
                }
            }
        }
        .formStyle(.grouped)
        .disabled(isSaving)
        .onAppear { syncFromTask(force: true) }
        .onChange(of: task.id) { _, _ in syncFromTask(force: true) }
        .onChange(of: task.version) { _, _ in syncFromTask(force: false) }
        .confirmationDialog("删除这条共享待办？", isPresented: $isConfirmingDelete, titleVisibility: .visible) {
            Button("删除", role: .destructive) {
                Task { await deleteTask() }
            }
            Button("取消", role: .cancel) {}
        }
    }

    private func syncFromTask(force: Bool = false) {
        let val = task.value
        if force || !titleDirty {
            titleDraft = val?.title ?? ""
            titleDirty = false
        }
        originalStatus = val?.status ?? "notStarted"
        if force || !didEditStatus {
            isCompletedDraft = val?.isCompleted ?? false
            didEditStatus = false
        }
        if force || !importanceDirty {
            importanceDraft = val?.importance ?? "normal"
            importanceDirty = false
        }
        originalDueDateTime = val?.dueDateTime
        if force || !didEditDueDate {
            if let key = val?.dueDateKey, let parsed = TodoDateUtils.date(fromKey: key) {
                hasDueDateDraft = true
                dueDateDraft = parsed
            } else {
                hasDueDateDraft = false
                dueDateDraft = Date()
            }
            didEditDueDate = false
        }
        if force || !assigneeDirty {
            assigneeUidDraft = val?.assigneeUid ?? ""
            assigneeDirty = false
        }
        if force || !categoriesDirty {
            categoriesDraft = TodoCategoryHelper.readTaskCategories(val?.categories ?? [])
            categoriesDirty = false
        }
        if force {
            newCategoryText = ""
            errorMessage = nil
        }
        if force || !noteDirty {
            noteDraft = val?.body?.content ?? ""
            noteDirty = false
        }
        if force || !checklistDirty {
            checklistDraft = val?.checklistItems ?? []
            checklistDirty = false
        }
        if force || !linksDirty {
            linkedResourcesDraft = val?.linkedResources ?? []
            linksDirty = false
        }
    }

    private func addSharedCategory(_ raw: String, fromSuggestion: Bool = false) {
        let merged = TodoCategoryHelper.mergeNewCategory(existing: categoriesDraft, rawInput: raw)
        if let err = merged.error {
            errorMessage = err
            return
        }
        errorMessage = nil
        if !fromSuggestion {
            newCategoryText = ""
        }
        guard merged.next != categoriesDraft else { return }
        categoriesDraft = merged.next
        categoriesDirty = true
    }

    private func addStep() {
        let trimmed = newStepTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        checklistDraft.append(SharedChecklistItem(id: UUID().uuidString.lowercased(), displayName: trimmed, isChecked: false))
        checklistDirty = true
        newStepTitle = ""
    }

    private func addLink() {
        guard let url = SharedInviteTokenParser.safeHttpURL(newLinkUrl) else { return }
        let label = newLinkLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        linkedResourcesDraft.append(SharedLinkedResource(
            id: UUID().uuidString.lowercased(),
            webUrl: url.absoluteString,
            displayName: label.isEmpty ? nil : label
        ))
        linksDirty = true
        newLinkUrl = ""
        newLinkLabel = ""
    }

    private func saveChanges() async {
        let trimmedTitle = titleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTitle.isEmpty else { return }
        if trimmedTitle.contains("\u{0}") || noteDraft.contains("\u{0}") {
            errorMessage = "内容包含非法空字符"
            return
        }

        let pendingCategoryRaw = newCategoryText.trimmingCharacters(in: .whitespacesAndNewlines)
        var effectiveCategories = categoriesDraft
        var effectiveCategoriesDirty = categoriesDirty
        if !pendingCategoryRaw.isEmpty {
            let merged = TodoCategoryHelper.mergeNewCategory(existing: categoriesDraft, rawInput: pendingCategoryRaw)
            if let err = merged.error {
                errorMessage = err
                return
            }
            effectiveCategories = merged.next
            if effectiveCategories != categoriesDraft {
                effectiveCategoriesDirty = true
            }
        }

        let resolvedCategories: [String]? = if !effectiveCategories.isEmpty {
            effectiveCategories
        } else if effectiveCategoriesDirty {
            []
        } else {
            nil
        }

        isSaving = true
        defer { isSaving = false }
        errorMessage = nil

        let resolvedStatus = didEditStatus
            ? (isCompletedDraft ? "completed" : "notStarted")
            : originalStatus
        let resolvedDueDateTime: SharedTaskDueDate? = if didEditDueDate {
            hasDueDateDraft
                ? SharedTaskDueDate(dateTime: "\(TodoDateUtils.dateKey(from: dueDateDraft))T00:00:00", timeZone: TimeZone.current.identifier)
                : nil
        } else {
            originalDueDateTime
        }
        let trimmedNote = noteDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let body: SharedTaskBody? = trimmedNote.isEmpty ? nil : SharedTaskBody(content: noteDraft, contentType: "text")

        let nextValue = SharedTaskValue(
            title: String(trimmedTitle.prefix(500)),
            status: resolvedStatus,
            importance: importanceDraft,
            body: body,
            dueDateTime: resolvedDueDateTime,
            checklistItems: checklistDraft.isEmpty ? nil : checklistDraft,
            linkedResources: linkedResourcesDraft.isEmpty ? nil : linkedResourcesDraft,
            assigneeUid: assigneeUidDraft.isEmpty ? nil : assigneeUidDraft,
            categories: resolvedCategories
        )

        if SharedCopyProjection.exceedsPayloadLimit(nextValue) {
            errorMessage = "待办内容超过 32 KB 单条限制，请精简备注或子步骤"
            return
        }

        let submittedTitle = titleDraft
        let submittedIsCompleted = isCompletedDraft
        let submittedDidEditStatus = didEditStatus
        let submittedImportance = importanceDraft
        let submittedHasDueDate = hasDueDateDraft
        let submittedDueDate = dueDateDraft
        let submittedDidEditDueDate = didEditDueDate
        let submittedAssignee = assigneeUidDraft
        let submittedCategories = categoriesDraft
        let submittedNewCategoryText = newCategoryText
        let submittedNote = noteDraft
        let submittedChecklist = checklistDraft
        let submittedLinks = linkedResourcesDraft

        do {
            _ = try await store.mutateTask(
                listId: listId,
                taskId: task.id,
                expectedVersion: task.version,
                value: nextValue
            )
            if titleDraft == submittedTitle {
                titleDirty = false
            }
            if isCompletedDraft == submittedIsCompleted && didEditStatus == submittedDidEditStatus {
                if submittedDidEditStatus {
                    originalStatus = resolvedStatus
                }
                didEditStatus = false
            }
            if importanceDraft == submittedImportance {
                importanceDirty = false
            }
            if hasDueDateDraft == submittedHasDueDate
                && (!submittedHasDueDate || dueDateDraft == submittedDueDate)
                && didEditDueDate == submittedDidEditDueDate
            {
                if submittedDidEditDueDate {
                    originalDueDateTime = resolvedDueDateTime
                }
                didEditDueDate = false
            }
            if assigneeUidDraft == submittedAssignee {
                assigneeDirty = false
            }
            if categoriesDraft == submittedCategories {
                categoriesDraft = effectiveCategories
                categoriesDirty = false
                if newCategoryText == submittedNewCategoryText {
                    newCategoryText = ""
                }
            } else if !pendingCategoryRaw.isEmpty, effectiveCategories != submittedCategories {
                let mergedPending = TodoCategoryHelper.mergeNewCategory(
                    existing: categoriesDraft,
                    rawInput: pendingCategoryRaw
                )
                if mergedPending.error == nil {
                    categoriesDraft = mergedPending.next
                }
                if newCategoryText == submittedNewCategoryText {
                    newCategoryText = ""
                }
            } else if newCategoryText == submittedNewCategoryText {
                newCategoryText = ""
            }
            if noteDraft == submittedNote {
                noteDirty = false
            }
            if checklistDraft == submittedChecklist {
                checklistDirty = false
            }
            if linkedResourcesDraft == submittedLinks {
                linksDirty = false
            }
            TodoFeedbackEngine.shared.playLightTap()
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
                taskId: task.id,
                expectedVersion: task.version,
                value: nil
            )
            onDeleted()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
