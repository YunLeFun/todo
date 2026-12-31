import SwiftUI

struct MacSharedListView: View {
    let container: TodoAppContainer
    let listId: String
    @Bindable var store: SharedListsStore
    @Binding var searchText: String
    @Binding var selection: MacTodoSelection?
    let onToggleInspector: () -> Void

    @State private var quickAddTitle: String = ""
    @State private var isSubmittingQuickAdd: Bool = false
    @State private var showCompleted: Bool = true
    @State private var tagFilter: TodoTagFilter = .all
    @State private var viewOptions = TodoTaskViewPreferences(sort: .updated)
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
    @State private var mutatingCompleteTaskIds: Set<String> = []
    @State private var pendingLingerUndoStatus: [String: TodoStatus] = [:]
    @State private var externalCelebrationTriggers: [String: Int] = [:]
    @FocusState private var isTaskListFocused: Bool
    @FocusState private var isQuickAddFocused: Bool
    @FocusState private var focusedGroupQuickAdd: Bool

    private var selectedTag: String? { tagFilter.selectedTagString }

    private var viewScope: TodoTaskViewScope {
        TodoTaskViewScope(uid: store.activeUid ?? TodoConfig.localUid, route: "shared:\(listId)")
    }

    private var viewMode: TodoTaskViewMode { viewOptions.group }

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
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        let tasks = (snapshot?.tasks ?? []).filter { task in
            guard task.deletedAt == nil, let value = task.value else { return false }
            return query.isEmpty || value.title.localizedCaseInsensitiveContains(query)
                || value.body?.content.localizedCaseInsensitiveContains(query) == true
                || value.checklistItems?.contains { $0.displayName.localizedCaseInsensitiveContains(query) } == true
                || TodoTagHelper.matchesSearch(tags: value.tags ?? [], query: query)
        }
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
        let activeTasks = viewOptions.sort.sortTasks(
            filteredTasks.filter { $0.value?.isCompleted == false && !optimisticCompletedIds.contains($0.id) },
            ignoreOrganizing: viewOptions.ignoreOrganizing
        )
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
                tagFilter: tagFilter,
                searchQuery: query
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
                    let showsTagBar = !currentListTags.isEmpty || !currentGroupTags.isEmpty || tagFilter != .all
                    if showsTagBar {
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
                        if let bannerError = localActionError ?? store.lastErrorMessage {
                            Section {
                                HStack(spacing: 8) {
                                    Image(systemName: "exclamationmark.triangle.fill")
                                        .foregroundStyle(TodoColors.overdueRed)
                                    Text(bannerError)
                                        .font(.caption)
                                    Spacer()
                                    Button("关闭") {
                                        self.localActionError = nil
                                        store.clearError()
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                }
                                .listRowSeparator(.hidden)
                            }
                        }

                        if groupedTagBuckets.isEmpty && displayedActiveTasks.isEmpty && displayedCompletedTasks.isEmpty {
                            Section {
                                if !query.isEmpty {
                                    ContentUnavailableView.search(text: query)
                                        .listRowSeparator(.hidden)
                                } else if tagFilter != .all {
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
                                                SmartAddButton(container: container, text: $groupQuickAddTitle, origin: .shared(listId), preset: bucket.tag)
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
                    .macTaskListStyle(showsTagBar: showsTagBar)
                    .focused($isTaskListFocused)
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
                                            .macFloatingChipSurface()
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
                            SmartAddButton(container: container, text: $quickAddTitle, origin: .shared(listId), preset: selectedTag)
                            TextField("添加共享待办…", text: $quickAddTitle)
                                .textFieldStyle(.plain)
                                .focused($isQuickAddFocused)
                                .help("输入 #标签 为待办添加标签")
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
                        .macQuickAddSurface(isFocused: isQuickAddFocused)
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
                TodoTaskViewMenu(options: viewScope.binding($viewOptions), shared: true)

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
                    onToggleInspector()
                } label: {
                    Label("详情栏", systemImage: "sidebar.right")
                }
            }
        }
        .onChange(of: viewScope, initial: true) { _, scope in
            viewOptions = scope.load()
        }
        .task(id: listId) {
            tagFilter = .all
            activeGroupQuickAddId = nil
            groupQuickAddTitle = ""
            pendingCreateDraft = nil
            taskPendingDelete = nil
            optimisticCompletedIds.removeAll()
            mutatingCompleteTaskIds.removeAll()
            pendingLingerUndoStatus.removeAll()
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
            mutatingCompleteTaskIds.removeAll()
            pendingLingerUndoStatus.removeAll()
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
            mutatingCompleteTaskIds.removeAll()
            pendingLingerUndoStatus.removeAll()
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
                        .foregroundStyle(MacRowTint(color: isVisuallyCompleted ? .secondary : (due.tone == .overdue ? TodoColors.overdueRed : .secondary)))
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
                                .fill(MacRowTint(color: TodoColors.tagAccentColor(for: tag)))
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
        .modifier(MacTaskRowHighlight(
            selected: selection == .sharedTask(listId: snapshot.list.id, taskId: task.id),
            focused: isTaskListFocused
        ))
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

        if let lingerEntry = completionCoordinator.lingerStore.entry(for: task.id) {
            let restoreStatus: TodoStatus = lingerEntry.previousStatus == .completed ? .notStarted : lingerEntry.previousStatus
            completionCoordinator.cancelExternalLinger(taskId: task.id)
            optimisticCompletedIds.remove(task.id)
            TodoFeedbackEngine.shared.playTaskUncompleted()
            if mutatingCompleteTaskIds.contains(task.id) {
                pendingLingerUndoStatus[task.id] = restoreStatus
                return
            }
            let latestTask = store.snapshotsByListId[listId]?.tasks.first(where: { $0.id == task.id }) ?? task
            if var latestValue = latestTask.value, latestValue.isCompleted {
                mutatingCompleteTaskIds.insert(task.id)
                defer { mutatingCompleteTaskIds.remove(task.id) }
                latestValue.status = restoreStatus.rawValue
                do {
                    _ = try await store.mutateTask(
                        listId: listId,
                        taskId: latestTask.id,
                        expectedVersion: latestTask.version,
                        value: latestValue,
                        allowVersionConflictQuickRetry: true
                    )
                } catch {
                    localActionError = error.localizedDescription
                }
            }
            return
        }

        guard !mutatingCompleteTaskIds.contains(task.id) else { return }
        mutatingCompleteTaskIds.insert(task.id)
        defer { mutatingCompleteTaskIds.remove(task.id) }

        let previousStatus = TodoStatus.fromWire(value.status)
        let nextCompleted = !value.isCompleted
        value.status = nextCompleted ? "completed" : "notStarted"
        if nextCompleted {
            let idx = displayedActiveSlice.firstIndex { $0.id == task.id }
            let insertAfterId: String? = if let idx, idx > 0 { displayedActiveSlice[idx - 1].id } else { nil }
            optimisticCompletedIds.insert(task.id)
            completionCoordinator.beginExternalLinger(
                taskId: task.id,
                insertAfterId: insertAfterId,
                previousStatus: previousStatus
            )
            if triggerExternalCelebration {
                externalCelebrationTriggers[task.id, default: 0] += 1
            }
        } else {
            optimisticCompletedIds.remove(task.id)
            TodoFeedbackEngine.shared.playTaskUncompleted()
        }

        do {
            let outcome = try await store.mutateTask(
                listId: listId,
                taskId: task.id,
                expectedVersion: task.version,
                value: value,
                allowVersionConflictQuickRetry: true
            )
            optimisticCompletedIds.remove(task.id)
            if let queuedRestore = pendingLingerUndoStatus.removeValue(forKey: task.id),
               let completedTask = outcome.task,
               var completedValue = completedTask.value,
               completedValue.isCompleted
            {
                completedValue.status = queuedRestore.rawValue
                _ = try await store.mutateTask(
                    listId: listId,
                    taskId: completedTask.id,
                    expectedVersion: completedTask.version,
                    value: completedValue,
                    allowVersionConflictQuickRetry: true
                )
            }
        } catch {
            pendingLingerUndoStatus.removeValue(forKey: task.id)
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
                value: value
            )
            TodoFeedbackEngine.shared.playLightTap()
        } catch {
            localActionError = error.localizedDescription
        }
    }
}

private struct MacSharedStepDragPayload: Codable {
    let taskId: String
    let stepId: String

    static let prefix = "yunle-shared-step-json:"

    func encoded() -> String {
        guard let data = try? JSONEncoder().encode(self),
              let json = String(data: data, encoding: .utf8)
        else {
            return ""
        }
        return Self.prefix + json
    }

    static func decode(from raw: String) -> MacSharedStepDragPayload? {
        guard raw.hasPrefix(prefix),
              let data = String(raw.dropFirst(prefix.count)).data(using: .utf8)
        else {
            return nil
        }
        return try? JSONDecoder().decode(MacSharedStepDragPayload.self, from: data)
    }
}

@MainActor
private final class SharedInspectorSaveCoordinator {
    private var tailTasks: [String: Task<Int?, Never>] = [:]
    private var activeCounts: [String: Int] = [:]

    @discardableResult
    func enqueue(
        taskKey: String,
        onStateChange: @escaping @MainActor (Bool) -> Void,
        operation: @escaping @MainActor (_ previousSavedVersion: Int?) async -> Int?
    ) -> Task<Int?, Never> {
        let previous = tailTasks[taskKey]
        activeCounts[taskKey, default: 0] += 1
        onStateChange(true)
        let task = Task<Int?, Never> { @MainActor in
            let prevVersion = await previous?.value
            let nextVersion = await operation(prevVersion)
            let nextCount = max(0, (self.activeCounts[taskKey] ?? 1) - 1)
            if nextCount == 0 {
                self.activeCounts.removeValue(forKey: taskKey)
                self.tailTasks.removeValue(forKey: taskKey)
                onStateChange(false)
            } else {
                self.activeCounts[taskKey] = nextCount
            }
            return nextVersion ?? prevVersion
        }
        tailTasks[taskKey] = task
        return task
    }
}

struct MacSharedTaskInspectorView: View {
    let listId: String
    let task: SharedTaskRecord
    let snapshot: SharedListSnapshot
    @Bindable var store: SharedListsStore
    let onDeleted: () -> Void

    @Environment(\.openURL) private var openURL

    private enum FocusField: Hashable {
        case title
        case note
        case step(String)
    }

    private enum FailedOperation {
        case save
        case delete
    }

    @FocusState private var focusedField: FocusField?

    @State private var loadedListId: String = ""
    @State private var loadedTaskId: String = ""
    @State private var loadedMembershipInstanceId: String?
    @State private var loadedUid: String?
    @State private var loadedSessionId: String?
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
    @State private var showDueDatePopover: Bool = false
    @State private var didEditDueDate: Bool = false
    @State private var assigneeUidDraft: String = ""
    @State private var assigneeDirty: Bool = false
    @State private var tagsDraft: [String] = []
    @State private var tagsDirty: Bool = false
    @State private var newTagText: String = ""
    @State private var tagErrorMessage: String?
    @State private var noteDraft: String = ""
    @State private var noteDirty: Bool = false
    @State private var draftBaseVersion: Int = 0
    @State private var draftRevision: Int = 0
    @State private var checklistDraft: [SharedChecklistItem] = []
    @State private var checklistDirty: Bool = false
    @State private var dropTargetStepIndex: Int?
    @State private var newStepTitle: String = ""
    @State private var newLinkUrl: String = ""
    @State private var newLinkLabel: String = ""
    @State private var linkedResourcesDraft: [SharedLinkedResource] = []
    @State private var linksDirty: Bool = false
    @State private var savingTaskKeys: Set<String> = []
    @State private var saveCoordinator = SharedInspectorSaveCoordinator()
    @State private var didSaveOnce: Bool = false
    @State private var isDeleting: Bool = false
    @State private var didDelete: Bool = false
    @State private var isSyncingFromTask: Bool = false
    @State private var debounceTask: Task<Void, Never>?
    @State private var isConfirmingDelete: Bool = false
    @State private var failedOperation: FailedOperation = .save
    @State private var errorMessage: String?

    private var currentLoadedKey: String {
        let lId = loadedListId.isEmpty ? listId : loadedListId
        let tId = loadedTaskId.isEmpty ? task.id : loadedTaskId
        return "\(lId)::\(tId)"
    }

    private var isSaving: Bool {
        savingTaskKeys.contains(currentLoadedKey)
    }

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
                        HStack(spacing: 8) {
                            Button("加载云端最新版本") {
                                store.clearRecoverableDraft(listId: listId, taskId: task.id)
                                store.clearConflict()
                                syncFromTask(force: true)
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .accessibilityIdentifier("mac_shared_conflict_use_latest")

                            if let serverTask = conflict.serverTask, serverTask.deletedAt == nil {
                                Button("覆盖保存我的修改") {
                                    store.clearConflict()
                                    if !didEditStatus, let serverVal = serverTask.value {
                                        originalStatus = serverVal.status
                                        isCompletedDraft = serverVal.isCompleted
                                    }
                                    if !didEditDueDate {
                                        originalDueDateTime = serverTask.value?.dueDateTime
                                    }
                                    draftBaseVersion = serverTask.version
                                    scheduleAutoSave(immediate: true, expectedVersionOverride: serverTask.version)
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                                .accessibilityIdentifier("mac_shared_conflict_overwrite")
                            }
                        }
                    }
                }
            }

            if let errorMessage, conflict == nil {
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
                                scheduleAutoSave(immediate: true)
                            }
                        }
                        .controlSize(.small)
                        .buttonStyle(.borderless)
                    }
                }
            }

            Section("基本信息") {
                MacInspectorTitleField(text: Binding(
                    get: { titleDraft },
                    set: {
                        guard !isSyncingFromTask else { return }
                        titleDraft = $0
                        titleDirty = true
                        draftRevision += 1
                        scheduleAutoSave(immediate: false)
                    }
                ))
                .focused($focusedField, equals: .title)
                .onSubmit {
                    if hasAnyDirtyDraft { scheduleAutoSave(immediate: true) }
                }

                Toggle("已完成", isOn: Binding(
                    get: { isCompletedDraft },
                    set: {
                        guard !isSyncingFromTask, $0 != isCompletedDraft else { return }
                        isCompletedDraft = $0
                        didEditStatus = true
                        draftRevision += 1
                        scheduleAutoSave(immediate: true)
                    }
                ))
                Toggle("标为重要", isOn: Binding(
                    get: { importanceDraft == "high" },
                    set: {
                        guard !isSyncingFromTask else { return }
                        let next = $0 ? "high" : "normal"
                        guard next != importanceDraft else { return }
                        importanceDraft = next
                        importanceDirty = true
                        draftRevision += 1
                        scheduleAutoSave(immediate: true)
                    }
                ))

                Picker("负责人", selection: Binding(
                    get: { assigneeUidDraft },
                    set: {
                        guard !isSyncingFromTask, $0 != assigneeUidDraft else { return }
                        assigneeUidDraft = $0
                        assigneeDirty = true
                        draftRevision += 1
                        scheduleAutoSave(immediate: true)
                    }
                )) {
                    Text("未指派").tag("")
                    ForEach(activeMembers) { member in
                        let name = member.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
                        Text((name?.isEmpty == false) ? name! : member.uid).tag(member.uid)
                    }
                }

                MacDueDatePickerBlock(
                    dueDateKey: hasDueDateDraft ? TodoDateUtils.dateKey(from: dueDateDraft) : nil,
                    today: Date(),
                    isPopoverPresented: $showDueDatePopover,
                    accessibilityPrefix: "mac_shared_inspector_due"
                ) { nextKey in
                    if let nextKey, let parsed = TodoDateUtils.date(fromKey: nextKey) {
                        hasDueDateDraft = true
                        dueDateDraft = parsed
                        didEditDueDate = true
                        draftRevision += 1
                        scheduleAutoSave(immediate: true)
                    } else if nextKey == nil {
                        hasDueDateDraft = false
                        didEditDueDate = true
                        draftRevision += 1
                        scheduleAutoSave(immediate: true)
                    }
                }
            }

            MacInspectorTagsSection(
                tags: tagsDraft,
                availableTags: TodoTagHelper.tagCountsFromLists(
                    snapshot.tasks.filter { $0.deletedAt == nil }.compactMap { $0.value?.tags }
                ).map(\.label),
                draft: $newTagText,
                error: $tagErrorMessage
            ) { next in
                tagsDraft = next
                tagsDirty = true
                draftRevision += 1
                scheduleAutoSave(immediate: true)
            }

            Section("子步骤") {
                let stepCount = checklistDraft.count
                ForEach(Array(checklistDraft.enumerated()), id: \.element.id) { index, item in
                    HStack(spacing: 6) {
                        if stepCount > 1 {
                            Image(systemName: "line.3.horizontal")
                                .font(.caption)
                                .foregroundStyle(.tertiary)
                                .help("拖动以调整步骤顺序")
                                .accessibilityHidden(true)
                        }

                        Button {
                            if let idx = checklistDraft.firstIndex(where: { $0.id == item.id }) {
                                checklistDraft[idx].isChecked.toggle()
                                checklistDirty = true
                                draftRevision += 1
                                scheduleAutoSave(immediate: true)
                            }
                        } label: {
                            Image(systemName: item.isChecked ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(item.isChecked ? TodoColors.todayGreen : .secondary)
                        }
                        .buttonStyle(.borderless)

                        TextField("子步骤", text: Binding(
                            get: {
                                checklistDraft.first(where: { $0.id == item.id })?.displayName ?? item.displayName
                            },
                            set: { next in
                                guard !isSyncingFromTask else { return }
                                if let idx = checklistDraft.firstIndex(where: { $0.id == item.id }) {
                                    checklistDraft[idx].displayName = next
                                    checklistDirty = true
                                    draftRevision += 1
                                    scheduleAutoSave(immediate: false)
                                }
                            }
                        ))
                        .focused($focusedField, equals: .step(item.id))
                        .onSubmit {
                            if hasAnyDirtyDraft { scheduleAutoSave(immediate: true) }
                        }

                        if stepCount > 1 {
                            Button {
                                guard index > 0 else { return }
                                checklistDraft.swapAt(index, index - 1)
                                checklistDirty = true
                                draftRevision += 1
                                scheduleAutoSave(immediate: true)
                            } label: {
                                Image(systemName: "chevron.up")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.borderless)
                            .disabled(index == 0)
                            .accessibilityIdentifier("mac_shared_step_move_up_\(item.id)")
                            .help("上移步骤")

                            Button {
                                guard index < stepCount - 1 else { return }
                                checklistDraft.swapAt(index, index + 1)
                                checklistDirty = true
                                draftRevision += 1
                                scheduleAutoSave(immediate: true)
                            } label: {
                                Image(systemName: "chevron.down")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.borderless)
                            .disabled(index >= stepCount - 1)
                            .accessibilityIdentifier("mac_shared_step_move_down_\(item.id)")
                            .help("下移步骤")
                        }

                        Button {
                            checklistDraft.removeAll { $0.id == item.id }
                            checklistDirty = true
                            draftRevision += 1
                            scheduleAutoSave(immediate: true)
                        } label: {
                            Image(systemName: "trash")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel("删除子步骤 \(item.displayName)")
                        .help("删除子步骤")
                    }
                    .padding(.vertical, 2)
                    .padding(.horizontal, 4)
                    .background(
                        RoundedRectangle(cornerRadius: 6)
                            .stroke(
                                dropTargetStepIndex == index ? TodoColors.accent : Color.clear,
                                lineWidth: 1.5
                            )
                    )
                    .accessibilityIdentifier("mac_shared_step_row_\(item.id)")
                    .draggable(MacSharedStepDragPayload(taskId: task.id, stepId: item.id).encoded()) {
                        Text(item.displayName)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 6))
                    }
                    .dropDestination(for: String.self) { items, _ in
                        defer {
                            dropTargetStepIndex = nil
                        }
                        guard let raw = items.first,
                              let payload = MacSharedStepDragPayload.decode(from: raw),
                              payload.taskId == task.id,
                              let sourceIndex = checklistDraft.firstIndex(where: { $0.id == payload.stepId }),
                              checklistDraft.indices.contains(index),
                              sourceIndex != index
                        else {
                            return false
                        }
                        let moved = checklistDraft.remove(at: sourceIndex)
                        checklistDraft.insert(moved, at: index)
                        checklistDirty = true
                        draftRevision += 1
                        scheduleAutoSave(immediate: true)
                        return true
                    } isTargeted: { targeted in
                        if targeted {
                            dropTargetStepIndex = index
                        } else if dropTargetStepIndex == index {
                            dropTargetStepIndex = nil
                        }
                    }
                    .contextMenu {
                        if stepCount > 1 {
                            Button {
                                guard index > 0 else { return }
                                checklistDraft.swapAt(index, index - 1)
                                checklistDirty = true
                                draftRevision += 1
                                scheduleAutoSave(immediate: true)
                            } label: {
                                Label("上移", systemImage: "arrow.up")
                            }
                            .disabled(index == 0)

                            Button {
                                guard index < stepCount - 1 else { return }
                                checklistDraft.swapAt(index, index + 1)
                                checklistDirty = true
                                draftRevision += 1
                                scheduleAutoSave(immediate: true)
                            } label: {
                                Label("下移", systemImage: "arrow.down")
                            }
                            .disabled(index >= stepCount - 1)
                        }
                        Button(role: .destructive) {
                            checklistDraft.removeAll { $0.id == item.id }
                            checklistDirty = true
                            draftRevision += 1
                            scheduleAutoSave(immediate: true)
                        } label: {
                            Label("删除", systemImage: "trash")
                        }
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
                MacInspectorNoteEditor(text: Binding(
                    get: { noteDraft },
                    set: {
                        guard !isSyncingFromTask else { return }
                        noteDraft = $0
                        noteDirty = true
                        draftRevision += 1
                        scheduleAutoSave(immediate: false)
                    }
                ))
                .focused($focusedField, equals: .note)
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
                            draftRevision += 1
                            scheduleAutoSave(immediate: true)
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
                HStack(spacing: 6) {
                    if isSaving {
                        ProgressView()
                            .controlSize(.small)
                        Text("正在自动保存…")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else if conflict != nil {
                        Text("存在协作冲突，已暂停自动保存")
                            .font(.caption)
                            .foregroundStyle(TodoColors.overdueRed)
                    } else if didSaveOnce && !hasAnyDirtyDraft && errorMessage == nil {
                        Text("已自动保存")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        Text("修改将自动保存")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }

                if canDelete {
                    Button("删除共享待办", role: .destructive) {
                        isConfirmingDelete = true
                    }
                    .disabled(isSaving || isDeleting)
                }
            }
        }
        .macTaskInspectorForm()
        .onAppear {
            loadedListId = listId
            loadedTaskId = task.id
            loadedMembershipInstanceId = snapshot.list.membershipInstanceId
            loadedUid = store.activeUid
            loadedSessionId = store.activeSessionId
            didDelete = false
            syncFromTask(force: true)
        }
        .onChange(of: focusedField) { previous, current in
            if previous != nil && current != previous && hasAnyDirtyDraft {
                scheduleAutoSave(immediate: true)
            }
        }
        .onChange(of: task.id) { _, nextTaskId in
            debounceTask?.cancel()
            debounceTask = nil
            if !loadedTaskId.isEmpty && loadedTaskId != nextTaskId && !didDelete {
                flushPendingEditsSerialized(
                    targetListId: loadedListId,
                    targetTaskId: loadedTaskId,
                    targetMembershipInstanceId: loadedMembershipInstanceId,
                    targetUid: loadedUid,
                    targetSessionId: loadedSessionId
                )
            }
            loadedListId = listId
            loadedTaskId = nextTaskId
            loadedMembershipInstanceId = snapshot.list.membershipInstanceId
            loadedUid = store.activeUid
            loadedSessionId = store.activeSessionId
            didDelete = false
            didSaveOnce = false
            syncFromTask(force: true)
        }
        .onChange(of: task.version) { _, _ in
            if !isSaving {
                syncFromTask(force: false)
            }
        }
        .onDisappear {
            debounceTask?.cancel()
            debounceTask = nil
            if !loadedTaskId.isEmpty && !didDelete {
                flushPendingEditsSerialized(
                    targetListId: loadedListId,
                    targetTaskId: loadedTaskId,
                    targetMembershipInstanceId: loadedMembershipInstanceId,
                    targetUid: loadedUid,
                    targetSessionId: loadedSessionId
                )
            }
        }
        .confirmationDialog("删除这条共享待办？", isPresented: $isConfirmingDelete, titleVisibility: .visible) {
            Button("删除", role: .destructive) {
                Task { await deleteTask() }
            }
            Button("取消", role: .cancel) {}
        }
    }

    private var hasAnyDirtyDraft: Bool {
        titleDirty
            || didEditStatus
            || importanceDirty
            || didEditDueDate
            || assigneeDirty
            || tagsDirty
            || noteDirty
            || checklistDirty
            || linksDirty
    }

    private func syncFromTask(force: Bool = false) {
        isSyncingFromTask = true
        defer { isSyncingFromTask = false }
        let val = task.value
        let shouldResetBaseVersion = force || !hasAnyDirtyDraft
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
            dropTargetStepIndex = nil
            showDueDatePopover = false
            newTagText = ""
            tagErrorMessage = nil
            failedOperation = .save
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
        if shouldResetBaseVersion {
            draftBaseVersion = task.version
        }
        if force, let recovered = store.recoverableDraft(listId: listId, taskId: task.id) {
            let draftVal = recovered.value
            draftBaseVersion = recovered.expectedVersion
            loadedMembershipInstanceId = recovered.membershipInstanceId
            titleDraft = draftVal.title
            titleDirty = true
            originalStatus = recovered.originalStatus
            isCompletedDraft = draftVal.isCompleted
            didEditStatus = recovered.didEditStatus
            importanceDraft = draftVal.importance ?? "normal"
            importanceDirty = true
            originalDueDateTime = recovered.originalDueDateTime
            if let key = draftVal.dueDateKey, let parsed = TodoDateUtils.date(fromKey: key) {
                hasDueDateDraft = true
                dueDateDraft = parsed
            } else {
                hasDueDateDraft = false
            }
            didEditDueDate = recovered.didEditDueDate
            assigneeUidDraft = draftVal.assigneeUid ?? ""
            assigneeDirty = true
            tagsDraft = TodoTagHelper.readTaskTags(draftVal.tags ?? [])
            tagsDirty = draftVal.tags != nil
            noteDraft = draftVal.body?.content ?? ""
            noteDirty = true
            checklistDraft = draftVal.checklistItems ?? []
            checklistDirty = true
            linkedResourcesDraft = draftVal.linkedResources ?? []
            linksDirty = true
            let hasConflict = store.conflictState?.listId == listId && store.conflictState?.taskId == task.id
            errorMessage = (hasConflict || recovered.isConflict) ? nil : "上次保存失败，已恢复未保存修改，可点击重试"
        }
    }

    private func addStep() {
        let trimmed = newStepTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        checklistDraft.append(SharedChecklistItem(id: UUID().uuidString.lowercased(), displayName: trimmed, isChecked: false))
        checklistDirty = true
        draftRevision += 1
        newStepTitle = ""
        scheduleAutoSave(immediate: true)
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
        draftRevision += 1
        newLinkUrl = ""
        newLinkLabel = ""
        scheduleAutoSave(immediate: true)
    }

    private func scheduleAutoSave(immediate: Bool, expectedVersionOverride: Int? = nil) {
        debounceTask?.cancel()
        debounceTask = nil
        guard !didDelete, !isDeleting else { return }
        failedOperation = .save
        let targetListId = loadedListId.isEmpty ? listId : loadedListId
        let targetTaskId = loadedTaskId.isEmpty ? task.id : loadedTaskId
        guard !(store.conflictState?.listId == targetListId && store.conflictState?.taskId == targetTaskId) else { return }
        if immediate {
            enqueueSaveSnapshot(expectedVersionOverride: expectedVersionOverride)
        } else {
            debounceTask = Task { @MainActor in
                try? await Task.sleep(nanoseconds: 600_000_000)
                guard !Task.isCancelled else { return }
                debounceTask = nil
                enqueueSaveSnapshot(expectedVersionOverride: nil)
            }
        }
    }

    private func buildPayloadValue(includePendingTag: Bool) -> (value: SharedTaskValue?, effectiveTags: [String], effectiveTagsDirty: Bool, pendingTagRaw: String, error: String?) {
        let trimmedTitle = titleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTitle.isEmpty else {
            return (nil, tagsDraft, tagsDirty, "", nil)
        }
        if trimmedTitle.contains("\u{0}") || noteDraft.contains("\u{0}") {
            return (nil, tagsDraft, tagsDirty, "", "内容包含非法空字符")
        }

        let pendingTagRaw = includePendingTag ? newTagText.trimmingCharacters(in: .whitespacesAndNewlines) : ""
        var effectiveTags = tagsDraft
        var effectiveTagsDirty = tagsDirty
        if !pendingTagRaw.isEmpty {
            let merged = TodoTagHelper.mergeNewTag(existing: tagsDraft, rawInput: pendingTagRaw)
            if let err = merged.error {
                return (nil, tagsDraft, tagsDirty, pendingTagRaw, err)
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
            return (nil, effectiveTags, effectiveTagsDirty, pendingTagRaw, "待办内容超过 32 KB 单条限制，请精简备注或子步骤")
        }
        return (nextValue, effectiveTags, effectiveTagsDirty, pendingTagRaw, nil)
    }

    @MainActor
    private func enqueueSaveSnapshot(expectedVersionOverride: Int? = nil) {
        guard !didDelete, !isDeleting else { return }
        let submittedListId = loadedListId.isEmpty ? listId : loadedListId
        let submittedTaskId = loadedTaskId.isEmpty ? task.id : loadedTaskId
        let submittedMembershipId = loadedMembershipInstanceId ?? snapshot.list.membershipInstanceId
        let submittedUid = loadedUid
        let submittedSessionId = loadedSessionId
        let submittedKey = "\(submittedListId)::\(submittedTaskId)"
        guard store.activeUid == submittedUid,
              store.activeSessionId == submittedSessionId,
              !(store.conflictState?.listId == submittedListId && store.conflictState?.taskId == submittedTaskId)
        else {
            return
        }

        let built = buildPayloadValue(includePendingTag: false)
        if let validationError = built.error {
            failedOperation = .save
            errorMessage = validationError
            return
        }
        guard let nextValue = built.value else { return }

        let submittedRevision = draftRevision
        let submittedTitle = titleDraft
        let submittedIsCompleted = isCompletedDraft
        let submittedOriginalStatus = originalStatus
        let submittedDidEditStatus = didEditStatus
        let submittedImportance = importanceDraft
        let submittedHasDueDate = hasDueDateDraft
        let submittedDueDate = dueDateDraft
        let submittedOriginalDueDateTime = originalDueDateTime
        let submittedDidEditDueDate = didEditDueDate
        let submittedAssignee = assigneeUidDraft
        let submittedTags = tagsDraft
        let submittedNote = noteDraft
        let submittedChecklist = checklistDraft
        let submittedLinks = linkedResourcesDraft
        let fallbackVersion = draftBaseVersion > 0 ? draftBaseVersion : task.version
        failedOperation = .save
        errorMessage = nil

        saveCoordinator.enqueue(
            taskKey: submittedKey,
            onStateChange: { saving in
                if saving {
                    savingTaskKeys.insert(submittedKey)
                } else {
                    savingTaskKeys.remove(submittedKey)
                }
            },
            operation: { previousSavedVersion in
                guard store.activeUid == submittedUid,
                      store.activeSessionId == submittedSessionId,
                      !(store.conflictState?.listId == submittedListId && store.conflictState?.taskId == submittedTaskId)
                else {
                    return nil
                }
                let expectedVersion = expectedVersionOverride ?? previousSavedVersion ?? fallbackVersion
                do {
                    let outcome = try await store.mutateTask(
                        listId: submittedListId,
                        taskId: submittedTaskId,
                        expectedVersion: expectedVersion,
                        value: nextValue,
                        expectedUid: submittedUid,
                        expectedSessionId: submittedSessionId,
                        expectedMembershipInstanceId: submittedMembershipId
                    )
                    store.clearRecoverableDraft(listId: submittedListId, taskId: submittedTaskId)
                    let savedVersion = outcome.task?.version
                    if loadedListId == submittedListId
                        && loadedTaskId == submittedTaskId
                        && loadedUid == submittedUid
                        && loadedSessionId == submittedSessionId
                    {
                        if let savedVersion {
                            draftBaseVersion = savedVersion
                        }
                        didSaveOnce = true
                        if titleDraft == submittedTitle {
                            titleDirty = false
                        }
                        if isCompletedDraft == submittedIsCompleted && didEditStatus == submittedDidEditStatus {
                            if submittedDidEditStatus {
                                originalStatus = nextValue.status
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
                                originalDueDateTime = nextValue.dueDateTime
                            }
                            didEditDueDate = false
                        }
                        if assigneeUidDraft == submittedAssignee {
                            assigneeDirty = false
                        }
                        if tagsDraft == submittedTags {
                            tagsDirty = false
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
                        if draftRevision == submittedRevision {
                            errorMessage = nil
                        }
                    }
                    return savedVersion
                } catch let apiError as SharedApiError {
                    if apiError.code == "version_conflict" {
                        if loadedListId == submittedListId
                            && loadedTaskId == submittedTaskId
                            && loadedUid == submittedUid
                            && loadedSessionId == submittedSessionId
                        {
                            errorMessage = nil
                        } else {
                            store.reportBackgroundSaveFailure(
                                listId: submittedListId,
                                taskId: submittedTaskId,
                                draft: nextValue,
                                expectedVersion: expectedVersion,
                                membershipInstanceId: submittedMembershipId,
                                originalStatus: submittedOriginalStatus,
                                didEditStatus: submittedDidEditStatus,
                                originalDueDateTime: submittedOriginalDueDateTime,
                                didEditDueDate: submittedDidEditDueDate,
                                isConflict: true,
                                message: nil,
                                expectedUid: submittedUid,
                                expectedSessionId: submittedSessionId
                            )
                        }
                    } else if loadedListId == submittedListId
                        && loadedTaskId == submittedTaskId
                        && loadedUid == submittedUid
                        && loadedSessionId == submittedSessionId
                    {
                        failedOperation = .save
                        errorMessage = apiError.localizedDescription
                    } else {
                        store.reportBackgroundSaveFailure(
                            listId: submittedListId,
                            taskId: submittedTaskId,
                            draft: nextValue,
                            expectedVersion: expectedVersion,
                            membershipInstanceId: submittedMembershipId,
                            originalStatus: submittedOriginalStatus,
                            didEditStatus: submittedDidEditStatus,
                            originalDueDateTime: submittedOriginalDueDateTime,
                            didEditDueDate: submittedDidEditDueDate,
                            isConflict: false,
                            message: "保存「\(nextValue.title)」失败：\(apiError.localizedDescription)",
                            expectedUid: submittedUid,
                            expectedSessionId: submittedSessionId
                        )
                    }
                    return nil
                } catch {
                    if loadedListId == submittedListId
                        && loadedTaskId == submittedTaskId
                        && loadedUid == submittedUid
                        && loadedSessionId == submittedSessionId
                    {
                        failedOperation = .save
                        errorMessage = error.localizedDescription
                    } else {
                        store.reportBackgroundSaveFailure(
                            listId: submittedListId,
                            taskId: submittedTaskId,
                            draft: nextValue,
                            expectedVersion: expectedVersion,
                            membershipInstanceId: submittedMembershipId,
                            originalStatus: submittedOriginalStatus,
                            didEditStatus: submittedDidEditStatus,
                            originalDueDateTime: submittedOriginalDueDateTime,
                            didEditDueDate: submittedDidEditDueDate,
                            isConflict: false,
                            message: "保存「\(nextValue.title)」失败：\(error.localizedDescription)",
                            expectedUid: submittedUid,
                            expectedSessionId: submittedSessionId
                        )
                    }
                    return nil
                }
            }
        )
    }

    private func flushPendingEditsSerialized(
        targetListId: String,
        targetTaskId: String,
        targetMembershipInstanceId: String?,
        targetUid: String?,
        targetSessionId: String?
    ) {
        guard !didDelete, !isDeleting else { return }
        guard hasAnyDirtyDraft || !newTagText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        let built = buildPayloadValue(includePendingTag: true)
        guard built.error == nil, let value = built.value else { return }
        let fallbackVersion = draftBaseVersion > 0 ? draftBaseVersion : task.version
        let origStatus = originalStatus
        let editedStatus = didEditStatus
        let origDue = originalDueDateTime
        let editedDue = didEditDueDate
        let targetKey = "\(targetListId)::\(targetTaskId)"
        let targetStore = store
        saveCoordinator.enqueue(
            taskKey: targetKey,
            onStateChange: { saving in
                if saving {
                    savingTaskKeys.insert(targetKey)
                } else {
                    savingTaskKeys.remove(targetKey)
                }
            },
            operation: { previousSavedVersion in
                guard targetStore.activeUid == targetUid,
                      targetStore.activeSessionId == targetSessionId
                else {
                    return nil
                }
                let expectedVersion = previousSavedVersion ?? fallbackVersion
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
                    return nil
                }
                do {
                    let outcome = try await targetStore.mutateTask(
                        listId: targetListId,
                        taskId: targetTaskId,
                        expectedVersion: expectedVersion,
                        value: value,
                        expectedUid: targetUid,
                        expectedSessionId: targetSessionId,
                        expectedMembershipInstanceId: targetMembershipInstanceId
                    )
                    targetStore.clearRecoverableDraft(listId: targetListId, taskId: targetTaskId)
                    return outcome.task?.version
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
                    return nil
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
                    return nil
                }
            }
        )
    }

    private func deleteTask() async {
        debounceTask?.cancel()
        debounceTask = nil
        didDelete = true
        isDeleting = true
        errorMessage = nil
        defer { isDeleting = false }
        let submittedListId = loadedListId.isEmpty ? listId : loadedListId
        let submittedTaskId = loadedTaskId.isEmpty ? task.id : loadedTaskId
        let submittedMembershipId = loadedMembershipInstanceId ?? snapshot.list.membershipInstanceId
        let submittedUid = loadedUid
        let submittedSessionId = loadedSessionId
        let fallbackVersion = draftBaseVersion > 0 ? draftBaseVersion : task.version
        let submittedKey = "\(submittedListId)::\(submittedTaskId)"
        let queued = saveCoordinator.enqueue(
            taskKey: submittedKey,
            onStateChange: { saving in
                if saving {
                    savingTaskKeys.insert(submittedKey)
                } else {
                    savingTaskKeys.remove(submittedKey)
                }
            },
            operation: { previousSavedVersion in
                guard store.activeUid == submittedUid,
                      store.activeSessionId == submittedSessionId
                else {
                    if loadedListId == submittedListId && loadedTaskId == submittedTaskId {
                        didDelete = false
                    }
                    return nil
                }
                let expectedVersion = previousSavedVersion ?? fallbackVersion
                do {
                    _ = try await store.mutateTask(
                        listId: submittedListId,
                        taskId: submittedTaskId,
                        expectedVersion: expectedVersion,
                        value: nil,
                        expectedUid: submittedUid,
                        expectedSessionId: submittedSessionId,
                        expectedMembershipInstanceId: submittedMembershipId
                    )
                    store.clearRecoverableDraft(listId: submittedListId, taskId: submittedTaskId)
                    guard loadedListId == submittedListId && loadedTaskId == submittedTaskId else {
                        return nil
                    }
                    onDeleted()
                    return nil
                } catch let apiError as SharedApiError {
                    guard loadedListId == submittedListId && loadedTaskId == submittedTaskId else {
                        return nil
                    }
                    didDelete = false
                    if apiError.code == "version_conflict" {
                        errorMessage = nil
                    } else {
                        failedOperation = .delete
                        errorMessage = apiError.localizedDescription
                    }
                    return nil
                } catch {
                    guard loadedListId == submittedListId && loadedTaskId == submittedTaskId else {
                        return nil
                    }
                    didDelete = false
                    failedOperation = .delete
                    errorMessage = error.localizedDescription
                    return nil
                }
            }
        )
        _ = await queued.value
    }
}
