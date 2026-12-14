import SwiftUI

struct MacSharedListView: View {
    let listId: String
    @Bindable var store: SharedListsStore
    @Binding var selection: MacTodoSelection?
    @Binding var isInspectorPresented: Bool

    @State private var quickAddTitle: String = ""
    @State private var isSubmittingQuickAdd: Bool = false
    @State private var showCompleted: Bool = true
    @State private var tagFilter: TodoTagFilter = .all
    @State private var viewMode: TodoTaskViewMode = .flat
    @State private var activeGroupQuickAddId: String? = nil
    @State private var groupQuickAddTitle: String = ""
    @State private var pendingCreateDraft: PendingMacSharedQuickAdd? = nil
    @State private var isManageSheetPresented: Bool = false
    @State private var isGroupTagsSheetPresented: Bool = false
    @State private var isHelpSheetPresented: Bool = false
    @State private var taskPendingDelete: SharedTaskRecord? = nil
    @State private var localActionError: String?
    @State private var completionCoordinator = TaskCompletionCoordinator()
    @State private var optimisticCompletedIds: Set<String> = []
    @State private var externalCelebrationTriggers: [String: Int] = [:]
    @FocusState private var isQuickAddFocused: Bool
    @FocusState private var focusedGroupQuickAdd: Bool

    private var selectedTag: String? { tagFilter.selectedTagString }

    private var viewModeStorageKey: String {
        "shared:\(listId)"
    }

    private struct PendingMacSharedQuickAdd: Equatable {
        let listId: String
        let sourceKey: String
        let rawInput: String
        let title: String
        let tags: [String]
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
        let currentListTags = TodoTagHelper.tagCountsFromLists(tasks.compactMap { $0.value?.tags })
        let currentGroupTags = TodoTagHelper.normalizeGroupTags(snapshot?.list.groupTags ?? summary?.groupTags ?? [])
        let uncategorizedCount = tasks.filter {
            ($0.value?.isCompleted == false)
                && !optimisticCompletedIds.contains($0.id)
                && TodoTagHelper.readTaskTags($0.value?.tags ?? []).isEmpty
        }.count
        let filteredTasks: [SharedTaskRecord] = {
            switch tagFilter {
            case .all:
                return tasks
            case .uncategorized:
                return tasks.filter { TodoTagHelper.readTaskTags($0.value?.tags ?? []).isEmpty }
            case .tag(let raw):
                let tagKey = TodoTagHelper.tagKey(raw)
                guard !tagKey.isEmpty else { return tasks }
                return tasks.filter { task in
                    TodoTagHelper.readTaskTags(task.value?.tags ?? []).contains {
                        TodoTagHelper.tagKey($0) == tagKey
                    }
                }
            }
        }()
        let filteredTasksById = Dictionary(filteredTasks.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let activeTasks = filteredTasks.filter { $0.value?.isCompleted == false && !optimisticCompletedIds.contains($0.id) }
        let completedTasks = filteredTasks.filter { $0.value?.isCompleted == true || optimisticCompletedIds.contains($0.id) }
        let displayedActiveTasks = completionCoordinator.lingerStore.displayedActiveItems(
            baseActive: activeTasks,
            allItemsById: filteredTasksById
        )
        let displayedCompletedTasks = completionCoordinator.lingerStore.displayedCompletedItems(
            baseCompleted: completedTasks
        )
        let groupedTagBuckets: [TodoTagGroupBucket<SharedTaskRecord>] = viewMode == .byTag
            ? TodoTagHelper.groupTasksByTag(
                displayedActiveTasks,
                tagsForItem: { $0.value?.tags ?? [] },
                groupTags: currentGroupTags,
                tagFilter: tagFilter
            )
            : []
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
                    if !currentListTags.isEmpty || !currentGroupTags.isEmpty || tagFilter != .all {
                        let selectedTagKey = selectedTag.map { TodoTagHelper.tagKey($0) }.flatMap { $0.isEmpty ? nil : $0 }
                        let chipsToRender: [TodoTagCount] = {
                            if let selectedTag,
                               let selectedTagKey,
                               !currentListTags.contains(where: { TodoTagHelper.tagKey($0.label) == selectedTagKey })
                            {
                                return [TodoTagCount(label: selectedTag, count: 0)] + currentListTags
                            }
                            return currentListTags
                        }()
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                TaskTagFilterChip(title: "全部", dotColor: nil, isSelected: tagFilter == .all, compact: true) {
                                    tagFilter = .all
                                }
                                if uncategorizedCount > 0 || tagFilter == .uncategorized {
                                    TaskTagFilterChip(
                                        title: "未分类 \(uncategorizedCount)",
                                        dotColor: nil,
                                        isSelected: tagFilter == .uncategorized,
                                        compact: true
                                    ) {
                                        tagFilter = tagFilter == .uncategorized ? .all : .uncategorized
                                    }
                                }
                                ForEach(chipsToRender, id: \.label) { item in
                                    let isSelected = selectedTagKey == TodoTagHelper.tagKey(item.label)
                                    TaskTagFilterChip(
                                        title: "#\(item.label) \(item.count)",
                                        dotColor: TodoColors.tagAccentColor(for: item.label),
                                        isSelected: isSelected,
                                        compact: true
                                    ) {
                                        tagFilter = isSelected ? .all : .tag(item.label)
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

                        if groupedTagBuckets.isEmpty && displayedActiveTasks.isEmpty && displayedCompletedTasks.isEmpty {
                            Section {
                                if tagFilter != .all {
                                    ContentUnavailableView {
                                        Label(
                                            tagFilter == .uncategorized
                                                ? "「未分类」下暂无待办"
                                                : "标签「#\(selectedTag ?? "")」下暂无待办",
                                            systemImage: "tag"
                                        )
                                    } description: {
                                        Text("清除标签筛选，或在下方直接添加带该标签的共享待办。")
                                    } actions: {
                                        Button("清除标签筛选") {
                                            tagFilter = .all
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
                            if viewMode == .byTag && !groupedTagBuckets.isEmpty {
                                ForEach(groupedTagBuckets) { bucket in
                                    Section {
                                        if activeGroupQuickAddId == bucket.id {
                                            HStack(spacing: 8) {
                                                TextField(
                                                    bucket.tag.map { "添加到 #\($0)…" } ?? "添加未分类共享待办…",
                                                    text: $groupQuickAddTitle
                                                )
                                                .textFieldStyle(.plain)
                                                .focused($focusedGroupQuickAdd)
                                                .disabled(isSubmittingQuickAdd)
                                                .onSubmit {
                                                    Task { await submitGroupQuickAdd(bucket) }
                                                }
                                                Button("添加") {
                                                    Task { await submitGroupQuickAdd(bucket) }
                                                }
                                                .buttonStyle(.borderedProminent)
                                                .controlSize(.small)
                                                .disabled(isSubmittingQuickAdd || groupQuickAddTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                                                Button {
                                                    activeGroupQuickAddId = nil
                                                    groupQuickAddTitle = ""
                                                } label: {
                                                    Image(systemName: "xmark")
                                                        .font(.caption.weight(.semibold))
                                                        .foregroundStyle(.secondary)
                                                }
                                                .buttonStyle(.plain)
                                            }
                                        }

                                        if bucket.items.isEmpty {
                                            Text("暂无进行中待办，点击「在此分组新建」直接归档到此分组。")
                                                .font(.caption)
                                                .foregroundStyle(.secondary)
                                        } else {
                                            ForEach(bucket.items) { task in
                                                sharedTaskRow(
                                                    task,
                                                    membersByUid: membersByUid,
                                                    snapshot: snapshot!,
                                                    displayedActiveSlice: bucket.items
                                                )
                                            }
                                        }
                                    } header: {
                                        HStack(spacing: 6) {
                                            if let tag = bucket.tag {
                                                Circle()
                                                    .fill(TodoColors.tagAccentColor(for: tag))
                                                    .frame(width: 7, height: 7)
                                            }
                                            Text(bucket.label)
                                                .foregroundStyle(.primary)
                                            Text("\(bucket.items.count)")
                                                .font(.caption.monospacedDigit())
                                                .foregroundStyle(.secondary)
                                            if bucket.isPinned {
                                                Text("置顶")
                                                    .font(.caption2.weight(.medium))
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 1)
                                                    .background(TodoColors.accent.opacity(0.12), in: Capsule())
                                                    .foregroundStyle(TodoColors.accent)
                                            }
                                            Spacer()
                                            Button {
                                                if activeGroupQuickAddId == bucket.id {
                                                    activeGroupQuickAddId = nil
                                                    groupQuickAddTitle = ""
                                                } else {
                                                    activeGroupQuickAddId = bucket.id
                                                    groupQuickAddTitle = ""
                                                    focusedGroupQuickAdd = true
                                                }
                                            } label: {
                                                Label("在此分组新建", systemImage: "plus")
                                                    .font(.caption.weight(.medium))
                                            }
                                            .buttonStyle(.plain)
                                            .foregroundStyle(TodoColors.accent)
                                        }
                                    }
                                }
                            } else if !displayedActiveTasks.isEmpty {
                                Section {
                                    ForEach(displayedActiveTasks) { task in
                                        sharedTaskRow(
                                            task,
                                            membersByUid: membersByUid,
                                            snapshot: snapshot!,
                                            displayedActiveSlice: displayedActiveTasks
                                        )
                                    }
                                }
                            }

                            if !completedTasks.isEmpty {
                                Section {
                                    if showCompleted {
                                        ForEach(displayedCompletedTasks) { task in
                                            sharedTaskRow(
                                                task,
                                                membersByUid: membersByUid,
                                                snapshot: snapshot!,
                                                displayedActiveSlice: displayedActiveTasks
                                            )
                                        }
                                    }
                                } header: {
                                    TaskCompletedSectionHeaderView(
                                        coordinator: completionCoordinator,
                                        count: completedTasks.count,
                                        showCompleted: showCompleted
                                    ) {
                                        withAnimation(.snappy) { showCompleted.toggle() }
                                    }
                                }
                            }
                        }
                    }
                    .listStyle(.inset)
                }
                .macBottomSafeAreaBar {
                    let parsedPreview = TodoTagHelper.parseQuickAddTags(
                        quickAddTitle,
                        presetTags: selectedTag.map { [$0] } ?? []
                    )
                    let listTags = currentListTags.map(\.label)
                    let trailingQuery = TodoTagHelper.detectTrailingTagQuery(quickAddTitle)
                    let prefixTags = trailingQuery.map {
                        TodoTagHelper.parseQuickAddTags(String(quickAddTitle[..<$0.tokenRange.lowerBound])).tags
                    } ?? []
                    let autocompleteTags: [String] = {
                        guard isQuickAddFocused, let trailingQuery else { return [] }
                        return TodoTagHelper.autocompleteCandidates(
                            query: trailingQuery.query,
                            groupTags: currentGroupTags,
                            existingTags: listTags,
                            excludeTags: prefixTags
                        )
                    }()

                    VStack(alignment: .leading, spacing: 6) {
                        if !autocompleteTags.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach(autocompleteTags, id: \.self) { candidate in
                                        Button {
                                            quickAddTitle = TodoTagHelper.applyTagAutocomplete(quickAddTitle, selectedTag: candidate)
                                            isQuickAddFocused = true
                                        } label: {
                                            HStack(spacing: 4) {
                                                Circle()
                                                    .fill(TodoColors.tagAccentColor(for: candidate))
                                                    .frame(width: 6, height: 6)
                                                Text("#\(candidate)")
                                                    .font(.caption.weight(.medium))
                                            }
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 3)
                                            .background(Color.secondary.opacity(0.14), in: Capsule())
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                                .padding(.horizontal, 4)
                            }
                        }

                        HStack(spacing: 10) {
                            Image(systemName: "plus.circle.fill")
                                .font(.title3)
                                .foregroundStyle(TodoColors.inboxTeal)
                            TextField("添加共享待办（支持 #标签）…", text: $quickAddTitle)
                                .textFieldStyle(.plain)
                                .focused($isQuickAddFocused)
                                .disabled(isSubmittingQuickAdd)
                                .onSubmit {
                                    Task { await submitQuickAdd() }
                                }
                            ForEach(Array(parsedPreview.tags.prefix(3)), id: \.self) { tag in
                                HStack(spacing: 4) {
                                    Circle()
                                        .fill(TodoColors.tagAccentColor(for: tag))
                                        .frame(width: 6, height: 6)
                                    Text("#\(tag)")
                                        .font(.caption2.weight(.medium))
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(TodoColors.accent.opacity(0.14), in: Capsule())
                                .foregroundStyle(TodoColors.accent)
                            }
                            if parsedPreview.tags.count > 3 {
                                Text("+\(parsedPreview.tags.count - 3)")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.secondary)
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
                    }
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
                    let next: TodoTaskViewMode = viewMode == .byTag ? .flat : .byTag
                    viewMode = next
                    TodoTagHelper.setViewMode(next, forKey: viewModeStorageKey)
                } label: {
                    Label(
                        viewMode == .byTag ? "按标签分组" : "平铺视图",
                        systemImage: viewMode == .byTag ? "rectangle.3.group.fill" : "rectangle.3.group"
                    )
                }
                .help(viewMode == .byTag ? "当前按标签分组展示，点击切换为平铺视图" : "切换为按标签分组展示")

                if snapshot != nil {
                    Button {
                        isGroupTagsSheetPresented = true
                    } label: {
                        Label("管理分组标签", systemImage: "tag")
                    }
                    .help("管理置顶分组标签或重命名/合并标签")
                }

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
            tagFilter = .all
            viewMode = TodoTagHelper.viewMode(forKey: viewModeStorageKey)
            activeGroupQuickAddId = nil
            groupQuickAddTitle = ""
            pendingCreateDraft = nil
            taskPendingDelete = nil
            optimisticCompletedIds.removeAll()
            externalCelebrationTriggers.removeAll()
            completionCoordinator.clearAll()
            await store.refreshSnapshot(listId: listId, force: false)
        }
        .onChange(of: store.activeUid) { _, _ in
            tagFilter = .all
            activeGroupQuickAddId = nil
            groupQuickAddTitle = ""
            pendingCreateDraft = nil
            taskPendingDelete = nil
            optimisticCompletedIds.removeAll()
            externalCelebrationTriggers.removeAll()
            completionCoordinator.clearAll()
        }
        .onChange(of: store.activeSessionId) { _, _ in
            tagFilter = .all
            activeGroupQuickAddId = nil
            groupQuickAddTitle = ""
            pendingCreateDraft = nil
            taskPendingDelete = nil
            optimisticCompletedIds.removeAll()
            externalCelebrationTriggers.removeAll()
            completionCoordinator.clearAll()
        }
        .confirmationDialog(
            "删除这条共享待办？",
            isPresented: Binding(
                get: { taskPendingDelete != nil },
                set: { if !$0 { taskPendingDelete = nil } }
            ),
            titleVisibility: .visible,
            presenting: taskPendingDelete
        ) { target in
            Button("删除", role: .destructive) {
                taskPendingDelete = nil
                Task { await deleteSharedTask(target) }
            }
            Button("取消", role: .cancel) {
                taskPendingDelete = nil
            }
        } message: { target in
            let title = target.value?.title ?? "这条待办"
            Text("删除「\(title)」后，所有成员都将同步移除且无法撤销。")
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
        .sheet(isPresented: $isGroupTagsSheetPresented) {
            MacSharedGroupTagsSheet(listId: listId, store: store)
        }
        .sheet(isPresented: $isHelpSheetPresented) {
            MacSharedHelpSheet()
        }
    }

    @ViewBuilder
    private func sharedTaskRow(
        _ task: SharedTaskRecord,
        membersByUid: [String: SharedListMember],
        snapshot: SharedListSnapshot,
        displayedActiveSlice: [SharedTaskRecord]
    ) -> some View {
        let value = task.value
        let isLingeringCompleted = completionCoordinator.lingerStore.contains(task.id)
        let isOptimisticCompleted = optimisticCompletedIds.contains(task.id)
        let isCompleted = (value?.isCompleted ?? false) || isOptimisticCompleted
        let isVisuallyCompleted = isCompleted || isLingeringCompleted
        let isImportant = value?.isImportant ?? false
        let assigneeMember = value?.assigneeUid.flatMap { uid in
            let member = membersByUid[uid]
            let display = member?.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
            return (
                uid: uid,
                name: (display?.isEmpty == false) ? display! : String(uid.prefix(8)),
                avatarUrl: member?.avatarUrl
            )
        }
        let taskTags = TodoTagHelper.readTaskTags(value?.tags ?? [])
        let hasMeta = value?.dueDateKey != nil
            || assigneeMember != nil
            || (value?.checklistItems?.isEmpty == false)
            || !taskTags.isEmpty

        TaskRowChrome(
            title: value?.title ?? "",
            isCompleted: isCompleted,
            isImportant: isImportant,
            isLingeringCompleted: isLingeringCompleted,
            hasMeta: hasMeta,
            celebrationTrigger: externalCelebrationTriggers[task.id, default: 0],
            onToggleComplete: {
                Task {
                    await toggleComplete(
                        task,
                        displayedActiveSlice: displayedActiveSlice,
                        triggerExternalCelebration: false
                    )
                }
            },
            onToggleImportant: {
                Task { await toggleImportant(task) }
            }
        ) {
            HStack(spacing: 8) {
                if let dueKey = value?.dueDateKey,
                   let due = TodoDateUtils.formatDueDisplay(dueKey)
                {
                    Label(due.label, systemImage: "calendar")
                        .foregroundStyle(isVisuallyCompleted ? .secondary : (due.tone == .overdue ? TodoColors.overdueRed : .secondary))
                }
                if let assigneeMember {
                    HStack(spacing: 4) {
                        MacSharedMemberAvatar(
                            displayName: assigneeMember.name,
                            uid: assigneeMember.uid,
                            avatarUrl: assigneeMember.avatarUrl,
                            size: 15
                        )
                        Text(assigneeMember.name)
                    }
                }
                if let items = value?.checklistItems, !items.isEmpty {
                    let done = items.count { $0.isChecked }
                    Label("\(done)/\(items.count)", systemImage: "checklist")
                }
                ForEach(Array(taskTags.prefix(3)), id: \.self) { tag in
                    Button {
                        let same = selectedTag != nil
                            && TodoTagHelper.tagKey(selectedTag!) == TodoTagHelper.tagKey(tag)
                        tagFilter = same ? .all : .tag(tag)
                    } label: {
                        HStack(spacing: 4) {
                            Circle()
                                .fill(TodoColors.tagAccentColor(for: tag))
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
                if taskTags.count > 3 {
                    Text("+\(taskTags.count - 3)")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
            .lineLimit(1)
        }
        .tag(MacTodoSelection.sharedTask(listId: snapshot.list.id, taskId: task.id))
        .contextMenu {
            Button(isVisuallyCompleted ? "标为未完成" : "标记完成") {
                Task {
                    await toggleComplete(
                        task,
                        displayedActiveSlice: displayedActiveSlice,
                        triggerExternalCelebration: true
                    )
                }
            }
            Button(isImportant ? "取消重要" : "标为重要") {
                Task { await toggleImportant(task) }
            }
            if snapshot.list.canDeleteTask(task, currentUid: store.activeUid) {
                Divider()
                Button("删除共享待办", role: .destructive) {
                    taskPendingDelete = task
                }
            }
        }
    }

    private func deleteSharedTask(_ task: SharedTaskRecord) async {
        do {
            _ = try await store.mutateTask(
                listId: listId,
                taskId: task.id,
                expectedVersion: task.version,
                value: nil
            )
            optimisticCompletedIds.remove(task.id)
            completionCoordinator.discardLinger(taskId: task.id)
            if selection == .sharedTask(listId: listId, taskId: task.id) {
                selection = nil
            }
        } catch {
            localActionError = error.localizedDescription
        }
    }

    private func submitSharedQuickAddInput(
        rawInput: String,
        presetTags: [String],
        sourceKey: String
    ) async -> Bool {
        guard !isSubmittingQuickAdd, let uid = store.activeUid else { return false }
        let parsed = TodoTagHelper.parseQuickAddTags(rawInput, presetTags: presetTags)
        let title = parsed.title
        guard !title.isEmpty else { return false }

        let membershipInstanceId = store.lists.first(where: { $0.id == listId })?.membershipInstanceId ?? ""
        let sessionId = store.activeSessionId

        let candidate: PendingMacSharedQuickAdd
        if let existing = pendingCreateDraft,
           existing.listId == listId,
           existing.sourceKey == sourceKey,
           existing.rawInput == rawInput,
           existing.title == title,
           existing.uid == uid,
           existing.sessionId == sessionId,
           existing.membershipInstanceId == membershipInstanceId
        {
            candidate = existing
        } else {
            candidate = PendingMacSharedQuickAdd(
                listId: listId,
                sourceKey: sourceKey,
                rawInput: rawInput,
                title: title,
                tags: parsed.tags,
                taskId: UUID().uuidString.lowercased(),
                mutationId: UUID().uuidString.lowercased(),
                uid: uid,
                sessionId: sessionId,
                membershipInstanceId: membershipInstanceId
            )
            pendingCreateDraft = candidate
        }

        let value = SharedTaskValue(
            title: String(candidate.title.prefix(500)),
            status: "notStarted",
            importance: "normal",
            tags: candidate.tags.isEmpty ? nil : candidate.tags
        )
        if SharedCopyProjection.exceedsPayloadLimit(value) {
            localActionError = "待办内容超过 32 KB 上限"
            return false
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
            }
            selection = .sharedTask(listId: listId, taskId: candidate.taskId)
            return true
        } catch {
            localActionError = error.localizedDescription
            return false
        }
    }

    private func submitQuickAdd() async {
        let trimmed = quickAddTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let ok = await submitSharedQuickAddInput(
            rawInput: trimmed,
            presetTags: selectedTag.map { [$0] } ?? [],
            sourceKey: "main"
        )
        if ok {
            quickAddTitle = ""
        }
    }

    private func submitGroupQuickAdd(_ bucket: TodoTagGroupBucket<SharedTaskRecord>) async {
        let trimmed = groupQuickAddTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let ok = await submitSharedQuickAddInput(
            rawInput: trimmed,
            presetTags: bucket.tag.map { [$0] } ?? [],
            sourceKey: "group:\(bucket.id)"
        )
        if ok {
            groupQuickAddTitle = ""
        }
    }

    private func toggleComplete(
        _ task: SharedTaskRecord,
        displayedActiveSlice: [SharedTaskRecord],
        triggerExternalCelebration: Bool
    ) async {
        guard var value = task.value else { return }

        if completionCoordinator.lingerStore.contains(task.id) {
            completionCoordinator.cancelExternalLinger(taskId: task.id)
            optimisticCompletedIds.remove(task.id)
            TodoFeedbackEngine.shared.playTaskUncompleted()
            if value.isCompleted {
                value.status = "notStarted"
                do {
                    _ = try await store.mutateTask(
                        listId: listId,
                        taskId: task.id,
                        expectedVersion: task.version,
                        value: value,
                        allowVersionConflictQuickRetry: true
                    )
                } catch {
                    localActionError = error.localizedDescription
                }
            }
            return
        }

        let nextCompleted = !value.isCompleted
        value.status = nextCompleted ? "completed" : "notStarted"
        if nextCompleted {
            let idx = displayedActiveSlice.firstIndex { $0.id == task.id }
            let insertAfterId: String? = if let idx, idx > 0 { displayedActiveSlice[idx - 1].id } else { nil }
            optimisticCompletedIds.insert(task.id)
            completionCoordinator.beginExternalLinger(taskId: task.id, insertAfterId: insertAfterId)
            TodoFeedbackEngine.shared.playTaskCompleted()
            if triggerExternalCelebration {
                externalCelebrationTriggers[task.id, default: 0] += 1
            }
        } else {
            optimisticCompletedIds.remove(task.id)
            TodoFeedbackEngine.shared.playTaskUncompleted()
        }

        do {
            _ = try await store.mutateTask(
                listId: listId,
                taskId: task.id,
                expectedVersion: task.version,
                value: value,
                allowVersionConflictQuickRetry: true
            )
            optimisticCompletedIds.remove(task.id)
        } catch {
            optimisticCompletedIds.remove(task.id)
            if nextCompleted {
                completionCoordinator.cancelExternalLinger(taskId: task.id)
            }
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
    @State private var tagsDraft: [String] = []
    @State private var tagsDirty: Bool = false
    @State private var newTagText: String = ""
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
        let canDelete = snapshot.list.canDeleteTask(task, currentUid: store.activeUid)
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

            let existingTagKeys = Set(tagsDraft.map { TodoTagHelper.tagKey($0) })
            let tagSuggestions: [String] = {
                var seen = existingTagKeys
                var list: [String] = []
                let listTags = TodoTagHelper.tagCountsFromLists(
                    snapshot.tasks.filter { $0.deletedAt == nil }.compactMap { $0.value?.tags }
                ).map(\.label)
                for tag in listTags + TodoTagHelper.presets {
                    let cleaned = TodoTagHelper.normalizeSingle(tag, maxCodePoints: TodoTagHelper.maxLength)
                    guard !cleaned.isEmpty else { continue }
                    let key = TodoTagHelper.canonicalKey(cleaned)
                    guard !seen.contains(key) else { continue }
                    seen.insert(key)
                    list.append(cleaned)
                    if list.count >= 10 { break }
                }
                return list
            }()

            Section("标签（\(tagsDraft.count)/\(TodoTagHelper.maxCount)）") {
                if !tagsDraft.isEmpty {
                    FlowLayout(spacing: 6, lineSpacing: 6) {
                        ForEach(tagsDraft, id: \.self) { tag in
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(TodoColors.tagAccentColor(for: tag))
                                    .frame(width: 7, height: 7)
                                Text("#\(tag)")
                                    .font(.caption.weight(.medium))
                                Button {
                                    let key = TodoTagHelper.tagKey(tag)
                                    let next = tagsDraft.filter { TodoTagHelper.tagKey($0) != key }
                                    guard next != tagsDraft else { return }
                                    tagsDraft = next
                                    tagsDirty = true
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
                        tagsDraft.count >= TodoTagHelper.maxCount
                            ? "已达 \(TodoTagHelper.maxCount) 个标签上限"
                            : "添加标签（如 工作 / 红色类别）",
                        text: $newTagText
                    )
                    .disabled(tagsDraft.count >= TodoTagHelper.maxCount)
                    .onSubmit {
                        addSharedTag(newTagText)
                    }

                    let canAdd = !newTagText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        && tagsDraft.count < TodoTagHelper.maxCount
                    if canAdd {
                        Button("添加") {
                            addSharedTag(newTagText)
                        }
                        .controlSize(.small)
                    }
                }

                if !tagSuggestions.isEmpty && tagsDraft.count < TodoTagHelper.maxCount {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(tagSuggestions, id: \.self) { tag in
                                Button {
                                    addSharedTag(tag, fromSuggestion: true)
                                } label: {
                                    HStack(spacing: 4) {
                                        Circle()
                                            .fill(TodoColors.tagAccentColor(for: tag))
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
        if force || !tagsDirty {
            tagsDraft = TodoTagHelper.readTaskTags(val?.tags ?? [])
            tagsDirty = false
        }
        if force {
            newTagText = ""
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

    private func addSharedTag(_ raw: String, fromSuggestion: Bool = false) {
        let merged = TodoTagHelper.mergeNewTag(existing: tagsDraft, rawInput: raw)
        if let err = merged.error {
            errorMessage = err
            return
        }
        errorMessage = nil
        if !fromSuggestion {
            newTagText = ""
        }
        guard merged.next != tagsDraft else { return }
        tagsDraft = merged.next
        tagsDirty = true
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

        let pendingTagRaw = newTagText.trimmingCharacters(in: .whitespacesAndNewlines)
        var effectiveTags = tagsDraft
        var effectiveTagsDirty = tagsDirty
        if !pendingTagRaw.isEmpty {
            let merged = TodoTagHelper.mergeNewTag(existing: tagsDraft, rawInput: pendingTagRaw)
            if let err = merged.error {
                errorMessage = err
                return
            }
            effectiveTags = merged.next
            if effectiveTags != tagsDraft {
                effectiveTagsDirty = true
            }
        }

        let resolvedTags: [String]? = if !effectiveTags.isEmpty {
            effectiveTags
        } else if effectiveTagsDirty {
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
            tags: resolvedTags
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
        let submittedTags = tagsDraft
        let submittedNewTagText = newTagText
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
            if tagsDraft == submittedTags {
                tagsDraft = effectiveTags
                tagsDirty = false
                if newTagText == submittedNewTagText {
                    newTagText = ""
                }
            } else if !pendingTagRaw.isEmpty, effectiveTags != submittedTags {
                let mergedPending = TodoTagHelper.mergeNewTag(
                    existing: tagsDraft,
                    rawInput: pendingTagRaw
                )
                if mergedPending.error == nil {
                    tagsDraft = mergedPending.next
                }
                if newTagText == submittedNewTagText {
                    newTagText = ""
                }
            } else if newTagText == submittedNewTagText {
                newTagText = ""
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
