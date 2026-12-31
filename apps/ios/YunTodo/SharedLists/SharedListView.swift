import SwiftUI

struct SharedListView: View {
    let container: TodoAppContainer
    let listId: String
    @Bindable var store: SharedListsStore
    let showSidebarTrigger: Bool
    let onOpenOverview: () -> Void
    let onOpenAccountSheet: () -> Void
    var onOpenSharedHelp: () -> Void = {}
    var showQuickCopyInviteBanner: Bool = false
    var onDismissQuickCopyInviteBanner: () -> Void = {}

    @State private var quickAddTitle: String = ""
    @State private var isSubmittingQuickAdd: Bool = false
    @State private var pendingQuickAdd: PendingQuickAdd?
    @State private var selectedTaskForDetail: SharedTaskRecord?
    @State private var isManageSheetPresented: Bool = false
    @State private var isGroupTagsSheetPresented: Bool = false
    @State private var showCompleted: Bool = true
    @State private var tagFilter: TodoTagFilter = .all
    @State private var viewOptions = TodoTaskViewPreferences(sort: .updated)
    @State private var activeGroupQuickAddId: String? = nil
    @State private var groupQuickAddTitle: String = ""
    @State private var taskPendingDelete: SharedTaskRecord? = nil
    @State private var localActionError: String?
    @State private var completionCoordinator = TaskCompletionCoordinator()
    @State private var optimisticCompletedIds: Set<String> = []
    @State private var mutatingCompleteTaskIds: Set<String> = []
    @State private var pendingLingerUndoStatus: [String: TodoStatus] = [:]
    @State private var externalCelebrationTriggers: [String: Int] = [:]
    @FocusState private var isQuickAddFocused: Bool
    @FocusState private var focusedGroupQuickAdd: Bool

    private var selectedTag: String? { tagFilter.selectedTagString }

    private var viewScope: TodoTaskViewScope {
        TodoTaskViewScope(uid: store.activeUid ?? TodoConfig.localUid, route: "shared:\(listId)")
    }

    private var viewMode: TodoTaskViewMode { viewOptions.group }

    private struct PendingQuickAdd: Equatable {
        let listId: String
        let sourceKey: String
        let rawInput: String
        let title: String
        let tags: [String]
        let taskId: String
        let mutationId: String
        let uid: String
        let sessionId: String?
    }

    private func openLinkedTask() {
        guard let link = container.pendingSharedTaskLink, link.listId == listId else { return }
        container.pendingSharedTaskLink = nil
        selectedTaskForDetail = store.snapshotsByListId[listId]?.tasks.first {
            $0.id == link.taskId && $0.deletedAt == nil && $0.value != nil
        }
        if selectedTaskForDetail == nil { container.sharedLinkError = "共享待办已不可用" }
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
                    Text(store.lastErrorMessage ?? "请下拉或点击重试加载共享清单。")
                } actions: {
                    Button("重新加载") {
                        Task { await store.refreshSnapshot(listId: listId, force: true) }
                    }
                    .buttonStyle(.borderedProminent)
                }
            } else {
                List {
                    if let snapshot {
                        Section {
                            headerCard(snapshot: snapshot, summary: summary)
                                .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                                .listRowSeparator(.hidden)
                                .listRowBackground(Color.clear)
                        }
                    }

                    if showQuickCopyInviteBanner {
                        Section {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(alignment: .top, spacing: 8) {
                                    Text("已从个人清单复制创建，原个人清单保持不变，两份清单各自更新")
                                        .font(.caption)
                                        .foregroundStyle(.primary)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                    Button {
                                        onDismissQuickCopyInviteBanner()
                                    } label: {
                                        Image(systemName: "xmark")
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(.secondary)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("关闭提示")
                                }
                                Button {
                                    onDismissQuickCopyInviteBanner()
                                    isManageSheetPresented = true
                                } label: {
                                    HStack(spacing: 5) {
                                        Image(systemName: "person.badge.plus")
                                        Text("邀请成员")
                                    }
                                    .font(.caption.weight(.semibold))
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                            }
                            .padding(.vertical, 4)
                        }
                    }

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
                        Section {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 8) {
                                    TaskTagFilterChip(title: "全部", dotColor: nil, isSelected: tagFilter == .all) {
                                        tagFilter = .all
                                    }
                                    if uncategorizedCount > 0 || tagFilter == .uncategorized {
                                        TaskTagFilterChip(
                                            title: "未分类 \(uncategorizedCount)",
                                            dotColor: nil,
                                            isSelected: tagFilter == .uncategorized
                                        ) {
                                            tagFilter = tagFilter == .uncategorized ? .all : .uncategorized
                                        }
                                    }
                                    ForEach(chipsToRender, id: \.label) { item in
                                        let isSelected = selectedTagKey == TodoTagHelper.tagKey(item.label)
                                        TaskTagFilterChip(
                                            title: "#\(item.label) \(item.count)",
                                            dotColor: TodoColors.tagAccentColor(for: item.label),
                                            isSelected: isSelected
                                        ) {
                                            tagFilter = isSelected ? .all : .tag(item.label)
                                        }
                                    }
                                }
                                .padding(.vertical, 4)
                            }
                            .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                        }
                    }

                    if groupedTagBuckets.isEmpty && displayedActiveTasks.isEmpty && displayedCompletedTasks.isEmpty {
                        Section {
                            if tagFilter != .all {
                                VStack(spacing: 10) {
                                    Image(systemName: "tag")
                                        .font(.largeTitle)
                                        .foregroundStyle(.tertiary)
                                    Text(
                                        tagFilter == .uncategorized
                                            ? "「未分类」下暂无待办"
                                            : "标签「#\(selectedTag ?? "")」下暂无待办"
                                    )
                                    .font(.subheadline.weight(.medium))
                                    Text("清除标签筛选，或在下方直接添加带该标签的共享待办。")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .multilineTextAlignment(.center)
                                    Button("清除标签筛选") {
                                        tagFilter = .all
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 20)
                            } else {
                                VStack(spacing: 10) {
                                    Image(systemName: "checklist")
                                        .font(.largeTitle)
                                        .foregroundStyle(.tertiary)
                                    Text("共享清单已就绪")
                                        .font(.subheadline.weight(.medium))
                                    Text("① 在下方输入框添加待办 · ② 点击「分享」复制链接给伙伴 · ③ 对方打开链接加入即可一起记录和勾选。")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .multilineTextAlignment(.center)
                                    Button {
                                        isManageSheetPresented = true
                                    } label: {
                                        HStack(spacing: 5) {
                                            Image(systemName: "link.badge.plus")
                                            Text("生成邀请链接")
                                        }
                                        .font(.caption.weight(.semibold))
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .controlSize(.small)
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 20)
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
                                        Text("暂无未完成待办，点击右上角「新建」直接归类到此分组。")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    } else {
                                        ForEach(bucket.items) { task in
                                            sharedTaskRow(
                                                task,
                                                snapshot: snapshot!,
                                                membersByUid: membersByUid,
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
                                            Label("新建", systemImage: "plus")
                                                .font(.caption.weight(.medium))
                                        }
                                        .buttonStyle(.plain)
                                        .foregroundStyle(TodoColors.accent)
                                    }
                                    .textCase(nil)
                                }
                            }
                        } else if !displayedActiveTasks.isEmpty {
                            Section("待办（\(activeTasks.count)）") {
                                ForEach(displayedActiveTasks) { task in
                                    sharedTaskRow(
                                        task,
                                        snapshot: snapshot!,
                                        membersByUid: membersByUid,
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
                                            snapshot: snapshot!,
                                            membersByUid: membersByUid,
                                            displayedActiveSlice: displayedActiveTasks
                                        )
                                        .modifier(TaskCompletedLandedRowModifier(coordinator: completionCoordinator, taskId: task.id))
                                    }
                                }
                            } header: {
                                TaskCompletedSectionHeaderView(
                                    coordinator: completionCoordinator,
                                    count: completedTasks.count,
                                    showCompleted: showCompleted
                                ) {
                                    withAnimation(.default) {
                                        showCompleted.toggle()
                                    }
                                }
                            }
                        }
                    }
                }
                .listStyle(.insetGrouped)
                .listSectionSpacing(.compact)
                .scrollDismissesKeyboard(.interactively)
                .refreshable {
                    await store.refreshSnapshot(listId: listId)
                }
            }
        }
        .bottomComposerBar {
            if let snapshot {
                let listTags = TodoTagHelper.tagCountsFromLists(
                    snapshot.tasks.filter { $0.deletedAt == nil }.compactMap { $0.value?.tags }
                ).map(\.label)
                sharedQuickAddBar(groupTags: snapshot.list.groupTags, listTags: listTags)
            }
        }
        .navigationTitle(snapshot?.list.title ?? summary?.title ?? "共享清单")
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Menu {
                    TodoTaskViewMenu(options: viewScope.binding($viewOptions), shared: true)

                    Button("管理分组标签", systemImage: "tag") {
                        isGroupTagsSheetPresented = true
                    }

                    Divider()

                    Button("成员与邀请管理", systemImage: "person.2.badge.gearshape") {
                        isManageSheetPresented = true
                    }

                    Button("刷新共享清单", systemImage: "arrow.clockwise") {
                        Task { await store.refreshSnapshot(listId: listId) }
                    }
                    .disabled(store.loadingSnapshotIds.contains(listId))

                    Divider()

                    Button("使用指南", systemImage: "questionmark.circle") {
                        onOpenSharedHelp()
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .accessibilityLabel("更多操作")
            }

            if showSidebarTrigger {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        onOpenOverview()
                    } label: {
                        Image(systemName: "sidebar.left")
                    }
                }
            }
        }
        .onChange(of: viewScope, initial: true) { _, scope in
            viewOptions = scope.load()
        }
        .task(id: listId) {
            quickAddTitle = ""
            activeGroupQuickAddId = nil
            groupQuickAddTitle = ""
            pendingQuickAdd = nil
            tagFilter = .all
            selectedTaskForDetail = nil
            taskPendingDelete = nil
            isManageSheetPresented = false
            isGroupTagsSheetPresented = false
            localActionError = nil
            optimisticCompletedIds.removeAll()
            mutatingCompleteTaskIds.removeAll()
            pendingLingerUndoStatus.removeAll()
            externalCelebrationTriggers.removeAll()
            completionCoordinator.clearAll()
            openLinkedTask()
            await store.refreshSnapshot(listId: listId)
        }
        .onChange(of: container.pendingSharedTaskLink) { _, _ in openLinkedTask() }
        .onChange(of: store.activeUid) { _, _ in
            quickAddTitle = ""
            activeGroupQuickAddId = nil
            groupQuickAddTitle = ""
            pendingQuickAdd = nil
            tagFilter = .all
            selectedTaskForDetail = nil
            taskPendingDelete = nil
            isManageSheetPresented = false
            isGroupTagsSheetPresented = false
            localActionError = nil
            optimisticCompletedIds.removeAll()
            mutatingCompleteTaskIds.removeAll()
            pendingLingerUndoStatus.removeAll()
            externalCelebrationTriggers.removeAll()
            completionCoordinator.clearAll()
        }
        .onChange(of: store.activeSessionId) { _, _ in
            quickAddTitle = ""
            activeGroupQuickAddId = nil
            groupQuickAddTitle = ""
            pendingQuickAdd = nil
            tagFilter = .all
            selectedTaskForDetail = nil
            taskPendingDelete = nil
            isManageSheetPresented = false
            isGroupTagsSheetPresented = false
            localActionError = nil
            optimisticCompletedIds.removeAll()
            mutatingCompleteTaskIds.removeAll()
            pendingLingerUndoStatus.removeAll()
            externalCelebrationTriggers.removeAll()
            completionCoordinator.clearAll()
        }
        .alert(
            "删除这条共享待办？",
            isPresented: Binding(
                get: { taskPendingDelete != nil },
                set: { if !$0 { taskPendingDelete = nil } }
            ),
            presenting: taskPendingDelete
        ) { target in
            Button("删除", role: .destructive) {
                taskPendingDelete = nil
                Task { await deleteTask(target) }
            }
            Button("取消", role: .cancel) {
                taskPendingDelete = nil
            }
        } message: { target in
            let title = target.value?.title ?? "这条待办"
            Text("删除「\(title)」后，所有成员都将同步移除且无法撤销。")
        }
        .sheet(item: $selectedTaskForDetail) { task in
            if let snapshot = store.snapshotsByListId[listId] {
                let latest = snapshot.tasks.first(where: { $0.id == task.id }) ?? task
                let listTags = TodoTagHelper.tagCountsFromLists(
                    snapshot.tasks.filter { $0.deletedAt == nil }.compactMap { $0.value?.tags }
                ).map(\.label)
                SharedTaskDetailSheet(
                    listId: listId,
                    initialTask: latest,
                    snapshot: snapshot,
                    store: store,
                    availableTags: listTags,
                    onDeleted: {
                        selectedTaskForDetail = nil
                    }
                )
            }
        }
        .sheet(isPresented: $isManageSheetPresented) {
            if let snapshot = store.snapshotsByListId[listId] {
                ShareManageSheet(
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
            NavigationStack {
                SharedGroupTagsManagerView(listId: listId, store: store, showsDismissButton: true)
            }
        }
        .alert("操作失败", isPresented: Binding(
            get: { localActionError != nil || store.lastErrorMessage != nil },
            set: {
                if !$0 {
                    localActionError = nil
                    store.clearError()
                }
            }
        )) {
            Button("确定", role: .cancel) {
                localActionError = nil
                store.clearError()
            }
        } message: {
            Text(localActionError ?? store.lastErrorMessage ?? "")
        }
    }

    @ViewBuilder
    private func headerCard(snapshot: SharedListSnapshot, summary: SharedListSummary?) -> some View {
        let activeMembers = snapshot.members.filter(\.active)
        let visibleMembers = Array(activeMembers.prefix(4))
        let extraCount = max(0, activeMembers.count - visibleMembers.count)

        HStack(spacing: 12) {
            HStack(spacing: -8) {
                ForEach(visibleMembers) { member in
                    let name = member.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
                    SharedMemberAvatarCircle(
                        displayName: (name?.isEmpty == false ? name : nil) ?? String(member.uid.prefix(8)),
                        uid: member.uid,
                        avatarUrl: member.avatarUrl,
                        size: 30
                    )
                    .overlay(
                        Circle()
                            .stroke(Color(uiColor: .systemGroupedBackground), lineWidth: 2)
                    )
                }
                if extraCount > 0 {
                    ZStack {
                        Circle()
                            .fill(Color(uiColor: .secondarySystemGroupedBackground))
                            .frame(width: 30, height: 30)
                        Text("+\(extraCount)")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
                    .overlay(
                        Circle()
                            .stroke(Color(uiColor: .systemGroupedBackground), lineWidth: 2)
                    )
                }
            }

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(snapshot.list.role == .owner ? "拥有者" : (snapshot.list.isAdmin == true ? "管理员" : "协作者"))
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2.5)
                        .background(
                            (snapshot.list.role == .owner ? TodoColors.accent : TodoColors.inboxTeal).opacity(0.14),
                            in: Capsule()
                        )
                        .foregroundStyle(snapshot.list.role == .owner ? TodoColors.accent : TodoColors.inboxTeal)

                    Text("\(activeMembers.count) 位成员")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)

                    if store.loadingSnapshotIds.contains(listId) {
                        ProgressView()
                            .controlSize(.mini)
                    }
                }
            }

            Spacer()

            Button {
                isManageSheetPresented = true
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "square.and.arrow.up")
                    Text("共享")
                }
                .font(.caption.weight(.semibold))
            }
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
            .controlSize(.small)
        }
    }

    private func submitSharedQuickAddInput(
        rawInput: String,
        presetTags: [String],
        sourceKey: String
    ) async -> Bool {
        guard let uid = store.activeUid else { return false }
        let parsed = TodoTagHelper.parseQuickAddTags(rawInput, presetTags: presetTags)
        let title = parsed.title
        guard !title.isEmpty else { return false }

        let sessionId = store.activeSessionId
        let candidate: PendingQuickAdd
        if let existing = pendingQuickAdd,
           existing.listId == listId,
           existing.sourceKey == sourceKey,
           existing.rawInput == rawInput,
           existing.title == title,
           existing.uid == uid,
           existing.sessionId == sessionId
        {
            candidate = existing
        } else {
            candidate = PendingQuickAdd(
                listId: listId,
                sourceKey: sourceKey,
                rawInput: rawInput,
                title: title,
                tags: parsed.tags,
                taskId: UUID().uuidString.lowercased(),
                mutationId: UUID().uuidString.lowercased(),
                uid: uid,
                sessionId: sessionId
            )
            pendingQuickAdd = candidate
        }

        let value = SharedTaskValue(
            title: String(candidate.title.prefix(500)),
            status: "notStarted",
            importance: "normal",
            body: nil,
            dueDateTime: nil,
            checklistItems: nil,
            linkedResources: nil,
            assigneeUid: nil,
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
                mutationId: candidate.mutationId
            )
            TodoFeedbackEngine.shared.playLightTap()
            if pendingQuickAdd == candidate {
                pendingQuickAdd = nil
            }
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
        triggerExternalCelebration: Bool = false
    ) async {
        guard var val = task.value else { return }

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
            if var latestVal = latestTask.value, latestVal.isCompleted {
                mutatingCompleteTaskIds.insert(task.id)
                defer { mutatingCompleteTaskIds.remove(task.id) }
                latestVal.status = restoreStatus.rawValue
                do {
                    _ = try await store.mutateTask(
                        listId: listId,
                        taskId: latestTask.id,
                        expectedVersion: latestTask.version,
                        value: latestVal,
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

        let previousStatus = TodoStatus.fromWire(val.status)
        let willComplete = !val.isCompleted
        val.status = willComplete ? "completed" : "notStarted"
        if willComplete {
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
                value: val,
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
            if willComplete {
                completionCoordinator.cancelExternalLinger(taskId: task.id)
            }
            localActionError = error.localizedDescription
        }
    }

    private func toggleImportant(_ task: SharedTaskRecord) async {
        guard var val = task.value else { return }
        val.importance = val.isImportant ? "normal" : "high"
        do {
            _ = try await store.mutateTask(
                listId: listId,
                taskId: task.id,
                expectedVersion: task.version,
                value: val
            )
        } catch {
            localActionError = error.localizedDescription
        }
    }

    private func deleteTask(_ task: SharedTaskRecord) async {
        do {
            _ = try await store.mutateTask(
                listId: listId,
                taskId: task.id,
                expectedVersion: task.version,
                value: nil
            )
            optimisticCompletedIds.remove(task.id)
            completionCoordinator.discardLinger(taskId: task.id)
            if selectedTaskForDetail?.id == task.id {
                selectedTaskForDetail = nil
            }
        } catch {
            localActionError = error.localizedDescription
        }
    }

    @ViewBuilder
    private func sharedQuickAddBar(groupTags: [String], listTags: [String]) -> some View {
        let parsedPreview = TodoTagHelper.parseQuickAddTags(
            quickAddTitle,
            presetTags: selectedTag.map { [$0] } ?? []
        )
        let canSubmit = !parsedPreview.title.isEmpty && !isSubmittingQuickAdd && parsedPreview.title.unicodeScalars.count <= TodoRepository.maxTitleLength
        let trailingQuery = TodoTagHelper.detectTrailingTagQuery(quickAddTitle)
        let prefixTags = trailingQuery.map {
            TodoTagHelper.parseQuickAddTags(String(quickAddTitle[..<$0.tokenRange.lowerBound])).tags
        } ?? []
        let autocompleteTags: [String] = {
            guard isQuickAddFocused, let trailingQuery else { return [] }
            return TodoTagHelper.autocompleteCandidates(
                query: trailingQuery.query,
                groupTags: groupTags,
                existingTags: listTags,
                excludeTags: prefixTags
            )
        }()
        let showTagTip = (isQuickAddFocused || !parsedPreview.title.isEmpty) && !parsedPreview.tags.isEmpty

        VStack(spacing: 8) {
            if !autocompleteTags.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(autocompleteTags, id: \.self) { candidate in
                            Button {
                                TodoFeedbackEngine.shared.playLightTap()
                                quickAddTitle = TodoTagHelper.applyTagAutocomplete(quickAddTitle, selectedTag: candidate)
                            } label: {
                                HStack(spacing: 4) {
                                    Circle()
                                        .fill(TodoColors.tagAccentColor(for: candidate))
                                        .frame(width: 6, height: 6)
                                    Text("#\(candidate)")
                                        .font(.caption.weight(.medium))
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .composerChipSurface()
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 16)
                }
                .transition(.opacity.combined(with: .move(edge: .bottom)))
            }

            ComposerGlassGroup {
                HStack(spacing: 8) {
                    HStack(spacing: 8) {
                        SmartAddButton(container: container, text: $quickAddTitle, origin: .shared(listId), preset: selectedTag)
                        TextField("添加共享待办（支持 #标签）…", text: $quickAddTitle)
                            .textFieldStyle(.plain)
                            .submitLabel(.done)
                            .focused($isQuickAddFocused)
                            .disabled(isSubmittingQuickAdd)
                            .onSubmit {
                                Task { await submitQuickAdd() }
                            }

                        Button {
                            Task { await submitQuickAdd() }
                        } label: {
                            if isSubmittingQuickAdd {
                                ProgressView()
                                    .controlSize(.small)
                                    .frame(minWidth: 32, minHeight: 32)
                            } else {
                                Image(systemName: "arrow.up.circle.fill")
                                    .font(.system(size: 28))
                                    .foregroundStyle(canSubmit ? TodoColors.accent : Color.secondary.opacity(0.35))
                                    .frame(minWidth: 32, minHeight: 32)
                            }
                        }
                        .buttonStyle(.plain)
                        .disabled(!canSubmit)
                        .accessibilityLabel("添加共享待办")
                    }
                    .padding(.leading, 14)
                    .padding(.trailing, 6)
                    .padding(.vertical, 5)
                    .composerFieldSurface()

                    if isQuickAddFocused {
                        Button {
                            isQuickAddFocused = false
                        } label: {
                            Image(systemName: "keyboard.chevron.compact.down")
                                .font(.system(size: 18, weight: .medium))
                                .foregroundStyle(.secondary)
                                .frame(width: 36, height: 36)
                                .contentShape(Circle())
                                .composerCircleSurface()
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("收起键盘")
                        .transition(.scale.combined(with: .opacity))
                    }
                }
                .padding(.horizontal, 16)
            }

            if showTagTip {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(Array(parsedPreview.tags.prefix(3)), id: \.self) { tag in
                            HStack(spacing: 4) {
                                Circle()
                                    .fill(TodoColors.tagAccentColor(for: tag))
                                    .frame(width: 7, height: 7)
                                Text("#\(tag)")
                                    .font(.caption.weight(.medium))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(TodoColors.accent)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .composerChipSurface(tint: TodoColors.accent, interactive: false)
                        }
                        if parsedPreview.tags.count > 3 {
                            Text("+\(parsedPreview.tags.count - 3)")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.horizontal, 18)
                }
                .transition(.opacity.combined(with: .move(edge: .bottom)))
            }
        }
        .padding(.vertical, 8)
        .bottomComposerBarSurface()
        .animation(.snappy(duration: 0.24), value: showTagTip)
        .animation(.snappy(duration: 0.2), value: isQuickAddFocused)
    }

    @ViewBuilder
    private func sharedTaskRow(
        _ task: SharedTaskRecord,
        snapshot: SharedListSnapshot,
        membersByUid: [String: SharedListMember],
        displayedActiveSlice: [SharedTaskRecord]
    ) -> some View {
        let isCompleted = task.value?.isCompleted ?? false
        let isLingeringCompleted = completionCoordinator.lingerStore.contains(task.id)
        let isOptimisticCompleted = optimisticCompletedIds.contains(task.id)
        let isVisuallyCompleted = isCompleted || isLingeringCompleted || isOptimisticCompleted
        let isImportant = task.value?.isImportant ?? false
        let canDelete = snapshot.list.canDeleteTask(task, currentUid: store.activeUid)

        SharedTaskRow(
            task: task,
            membersByUid: membersByUid,
            isLingeringCompleted: isLingeringCompleted,
            isOptimisticCompleted: isOptimisticCompleted,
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
            },
            onSelect: {
                selectedTaskForDetail = task
            },
            onSelectTag: { tag in
                let same = selectedTag != nil
                    && TodoTagHelper.tagKey(selectedTag!) == TodoTagHelper.tagKey(tag)
                tagFilter = same ? .all : .tag(tag)
            }
        )
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button {
                Task {
                    await toggleComplete(
                        task,
                        displayedActiveSlice: displayedActiveSlice,
                        triggerExternalCelebration: true
                    )
                }
            } label: {
                Label(
                    isVisuallyCompleted ? "标为未完成" : "完成",
                    systemImage: isVisuallyCompleted ? "arrow.uturn.backward" : "checkmark"
                )
            }
            .tint(TodoColors.accent)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if canDelete {
                Button {
                    taskPendingDelete = task
                } label: {
                    Label("删除", systemImage: "trash")
                }
                .tint(.red)
            }
        }
        .contextMenu {
            Button(
                isVisuallyCompleted ? "标为未完成" : "完成",
                systemImage: isVisuallyCompleted ? "arrow.uturn.backward" : "checkmark.circle"
            ) {
                Task {
                    await toggleComplete(
                        task,
                        displayedActiveSlice: displayedActiveSlice,
                        triggerExternalCelebration: true
                    )
                }
            }
            Button(
                isImportant ? "取消重要" : "标为重要",
                systemImage: isImportant ? "star.slash" : "star"
            ) {
                Task { await toggleImportant(task) }
            }
            if canDelete {
                Divider()
                Button("删除待办", systemImage: "trash", role: .destructive) {
                    taskPendingDelete = task
                }
            }
        }
    }
}

private struct SharedTaskRow: View {
    let task: SharedTaskRecord
    let membersByUid: [String: SharedListMember]
    let isLingeringCompleted: Bool
    let isOptimisticCompleted: Bool
    let celebrationTrigger: Int
    let onToggleComplete: () -> Void
    let onToggleImportant: () -> Void
    let onSelect: () -> Void
    var onSelectTag: ((String) -> Void)? = nil

    var body: some View {
        let value = task.value
        let isCompleted = (value?.isCompleted ?? false) || isOptimisticCompleted
        let isVisuallyCompleted = isCompleted || isLingeringCompleted
        let displayedStatus = TodoStatus.resolvedDisplayStatus(value?.todoStatus ?? .notStarted, isVisuallyCompleted: isVisuallyCompleted)
        let isImportant = value?.isImportant ?? false
        let checklistTotal = value?.checklistItems?.count ?? 0
        let checklistDone = value?.checklistItems?.filter(\.isChecked).count ?? 0
        let taskTags = TodoTagHelper.readTaskTags(value?.tags ?? [])
        let assigneeMember = value?.assigneeUid.flatMap { uid in
            let member = membersByUid[uid]
            let name = member?.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
            return (
                uid: uid,
                name: (name?.isEmpty == false ? name : nil) ?? String(uid.prefix(8)),
                avatarUrl: member?.avatarUrl
            )
        }
        let actorUid = isVisuallyCompleted ? (task.completedByUid ?? task.updatedByUid) : task.updatedByUid
        let actorName = membersByUid[actorUid]?.displayName ?? String(actorUid.prefix(8))

        TaskRowChrome(
            title: value?.title ?? "",
            isCompleted: isCompleted,
            isImportant: isImportant,
            isLingeringCompleted: isLingeringCompleted,
            hasMeta: true,
            celebrationTrigger: celebrationTrigger,
            onToggleComplete: onToggleComplete,
            onToggleImportant: onToggleImportant,
            onTap: onSelect
        ) {
            FlowLayout(spacing: 8, lineSpacing: 4) {
                if displayedStatus.secondaryStatusLabel != nil {
                    TaskStatusBadge(status: displayedStatus, compact: true)
                }

                if let assigneeMember {
                    HStack(spacing: 4) {
                        SharedMemberAvatarCircle(
                            displayName: assigneeMember.name,
                            uid: assigneeMember.uid,
                            avatarUrl: assigneeMember.avatarUrl,
                            size: 16
                        )
                        Text(assigneeMember.name)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(TodoColors.accent)
                    }
                    .padding(.trailing, 6)
                    .padding(.leading, 2)
                    .padding(.vertical, 1.5)
                    .background(TodoColors.accent.opacity(0.1), in: Capsule())
                }
                if let dueKey = value?.dueDateKey,
                   let due = TodoDateUtils.formatDueDisplay(dueKey)
                {
                    HStack(spacing: 3) {
                        Image(systemName: "calendar")
                        Text(due.label)
                    }
                    .font(.caption2)
                    .foregroundStyle(
                        isVisuallyCompleted
                            ? .secondary
                            : (due.tone == .overdue
                                ? TodoColors.overdueRed
                                : (due.tone == .today ? TodoColors.accent : .secondary))
                    )
                }
                if checklistTotal > 0 {
                    Label("\(checklistDone)/\(checklistTotal)", systemImage: "checklist")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                if let note = value?.body?.content, !note.isEmpty {
                    Image(systemName: "note.text")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                ForEach(Array(taskTags.prefix(3)), id: \.self) { tag in
                    HStack(spacing: 4) {
                        Circle()
                            .fill(TodoColors.tagAccentColor(for: tag))
                            .frame(width: 6, height: 6)
                        Text("#\(tag)")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(Color(.tertiarySystemFill), in: Capsule())
                    .contentShape(Capsule())
                    .onTapGesture {
                        onSelectTag?(tag)
                    }
                }
                if taskTags.count > 3 {
                    Text("+\(taskTags.count - 3)")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                Text(isVisuallyCompleted ? "\(actorName) 完成" : "\(actorName) 更新")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
    }
}
