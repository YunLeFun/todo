import SwiftUI

struct MacTodoTaskListView: View {
    let filter: TodoFilter
    @Bindable var container: TodoAppContainer
    @Binding var selection: MacTodoSelection?
    @Binding var sortMode: TodoSortMode
    @Binding var searchText: String
    let onToggleInspector: () -> Void
    let quickAddFocusTrigger: Int
    let onRenameList: (TodoListItem) -> Void
    let onDeleteList: (TodoListItem) -> Void
    let onCopyListToShared: (TodoListItem) -> Void
    let onUndoPayload: (UndoBannerPayload) -> Void

    @State private var quickAddTitle: String = ""
    @State private var showCompleted: Bool = false
    @State private var tagFilter: TodoTagFilter = .all
    @State private var viewMode: TodoTaskViewMode = .flat
    @State private var activeGroupQuickAddId: String? = nil
    @State private var groupQuickAddTitle: String = ""
    @State private var isSuggestionsPopoverPresented: Bool = false
    @State private var isMultiSelectMode: Bool = false
    @State private var selectedTaskIds: Set<String> = []
    @State private var isBatchDeleteConfirmPresented: Bool = false
    @State private var isBatchActionRunning: Bool = false
    @State private var isAddExistingSheetPresented: Bool = false
    @State private var pendingClearOverdueTaskIds: [String]? = nil
    @State private var coordinator = TaskCompletionCoordinator()
    @State private var externalCelebrationTriggers: [String: Int] = [:]
    @FocusState private var isTaskListFocused: Bool
    @FocusState private var isQuickAddFocused: Bool
    @FocusState private var focusedGroupQuickAdd: Bool
    @AppStorage(MyDayDisplayStrategyStorageKeys.preferenceKey, store: TodoConfig.sharedDefaults)
    private var myDayStrategyRaw: String = MyDayDisplayStrategy.includeOverdue.rawValue

    @Environment(\.openSettings) private var openSettings
    @Environment(MacSettingsNavigation.self) private var settingsNavigation: MacSettingsNavigation?

    private struct PlannedBucket: Identifiable {
        let horizon: PlannedHorizon
        let tasks: [TodoTaskItem]
        let overdueTargets: [TodoTaskItem]
        var id: PlannedHorizon { horizon }
    }

    private struct TaskListViewState {
        let snapshot: TodoUiSnapshot
        let syncState: SyncUiState
        let authSnapshot: AuthSnapshot
        let today: Date
        let listTitlesById: [String: String]
        let currentViewTags: [TodoTagCount]
        let uncategorizedCount: Int
        let activeTasks: [TodoTaskItem]
        let completedTasks: [TodoTaskItem]
        let displayedActive: [TodoTaskItem]
        let displayedCompleted: [TodoTaskItem]
        let isTagGrouped: Bool
        let groupedTagBuckets: [TodoTagGroupBucket<TodoTaskItem>]
        let plannedBuckets: [PlannedBucket]
        let todayOverdueTargets: [TodoTaskItem]
        let isEmpty: Bool
        let hasBanners: Bool
        let showListChip: Bool
        let currentCustomList: TodoListItem?
        let visibleSelectableTaskIds: [String]
        let allVisibleSelected: Bool
        let batchWillComplete: Bool
        let batchWillAddMyDay: Bool
        let batchWillMarkImportant: Bool
    }

    private var batchDeleteDialogTitle: String {
        "删除选中的 \(selectedTaskIds.count) 条待办？"
    }

    private var clearOverdueDialogTitle: String {
        let count = pendingClearOverdueTaskIds?.count ?? 0
        return "清除这 \(count) 项已逾期任务的截止日期？"
    }

    private var isClearOverdueDialogPresented: Binding<Bool> {
        Binding(
            get: { pendingClearOverdueTaskIds != nil },
            set: { if !$0 { pendingClearOverdueTaskIds = nil } }
        )
    }

    private var myDayStrategy: MyDayDisplayStrategy {
        MyDayDisplayStrategy.fromRaw(myDayStrategyRaw)
    }

    private var selectedTag: String? { tagFilter.selectedTagString }

    private var viewModeStorageKey: String {
        "personal:\(filter.storageKey)"
    }

    private func buildViewState() -> TaskListViewState {
        let repo = container.repository
        let snapshot = repo.snapshot
        let syncState = repo.syncState
        let authSnapshot = container.authSnapshot
        let today = Date()
        let listTitlesById = Dictionary(snapshot.lists.map { ($0.id, $0.value.title) }, uniquingKeysWith: { _, latest in latest })

        let filteredByRoute = filter.filterTasks(snapshot.tasks, today: today, myDayStrategy: myDayStrategy)
        let baseFiltered = filteredByRoute.filter { task in
            TodoSearchHelper.matches(task, query: searchText, listTitles: listTitlesById)
        }
        let currentViewTags = TodoTagHelper.tagCountsFromLists(baseFiltered.map(\.value.tags))
        let uncategorizedCount = baseFiltered.filter {
            !$0.value.isCompleted && TodoTagHelper.readTaskTags($0.value.tags).isEmpty
        }.count
        let filtered: [TodoTaskItem] = {
            switch tagFilter {
            case .all:
                return baseFiltered
            case .uncategorized:
                return baseFiltered.filter { TodoTagHelper.readTaskTags($0.value.tags).isEmpty }
            case .tag(let raw):
                let tagKey = TodoTagHelper.tagKey(raw)
                guard !tagKey.isEmpty else { return baseFiltered }
                return baseFiltered.filter { task in
                    TodoTagHelper.readTaskTags(task.value.tags).contains {
                        TodoTagHelper.tagKey($0) == tagKey
                    }
                }
            }
        }()
        let activeTasks = sortMode.sortTasks(filtered.filter { !$0.value.isCompleted })
        let completedTasks = filtered.filter(\.value.isCompleted)
        let allTasksById = Dictionary(snapshot.tasks.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let displayedActive = coordinator.lingerStore.displayedActiveTasks(
            baseActive: activeTasks,
            allTasksById: allTasksById,
            plannedHorizon: nil,
            matchAnyHorizon: true
        )
        let displayedCompleted = coordinator.lingerStore.displayedCompletedTasks(baseCompleted: completedTasks)
        let isTagGrouped = filter != .planned && viewMode == .byTag
        let groupedTagBuckets: [TodoTagGroupBucket<TodoTaskItem>] = isTagGrouped
            ? TodoTagHelper.groupTasksByTag(
                displayedActive,
                tagsForItem: \.value.tags,
                tagFilter: tagFilter,
                searchQuery: searchText
            )
            : []
        let plannedBuckets: [PlannedBucket] = filter == .planned
            ? PlannedHorizon.allCases.compactMap { horizon in
                let bucket = activeTasks.filter {
                    TodoDateUtils.bucketForDueDate($0.value.dueDateKey, today: today) == horizon
                }
                let displayedBucket = coordinator.lingerStore.displayedActiveTasks(
                    baseActive: bucket,
                    allTasksById: allTasksById,
                    plannedHorizon: horizon,
                    matchAnyHorizon: false
                )
                guard !displayedBucket.isEmpty else { return nil }
                let overdueTargets = horizon == .overdue
                    ? displayedBucket.filter { !$0.value.isCompleted && !coordinator.lingerStore.contains($0.id) }
                    : []
                return PlannedBucket(horizon: horizon, tasks: displayedBucket, overdueTargets: overdueTargets)
            }
            : []

        let todayOverdueTargets: [TodoTaskItem] = (filter == .today && myDayStrategy == .includeOverdue)
            ? activeTasks.filter {
                !coordinator.lingerStore.contains($0.id)
                    && TodoDateUtils.bucketForDueDate($0.value.dueDateKey, today: today) == .overdue
            }
            : []

        let hasVisibleActive = filter == .planned ? !plannedBuckets.isEmpty : !displayedActive.isEmpty
        let isEmpty = !hasVisibleActive && displayedCompleted.isEmpty
        let hasBanners = !syncState.notices.isEmpty || authSnapshot.status == .reauthRequired
        let showListChip: Bool = {
            if case .customList = filter { return false }
            return true
        }()
        let currentCustomList: TodoListItem? = {
            if case let .customList(listId) = filter {
                return snapshot.lists.first(where: { $0.id == listId })
            }
            return nil
        }()
        let visibleSelectableTaskIds: [String] = {
            var ids: [String] = []
            if filter == .planned {
                ids.append(contentsOf: plannedBuckets.flatMap { $0.tasks.map(\.id) })
            } else if isTagGrouped && !groupedTagBuckets.isEmpty {
                ids.append(contentsOf: groupedTagBuckets.flatMap { $0.items.map(\.id) })
            } else {
                ids.append(contentsOf: displayedActive.map(\.id))
            }
            if showCompleted {
                ids.append(contentsOf: displayedCompleted.map(\.id))
            }
            return Array(NSOrderedSet(array: ids)) as? [String] ?? ids
        }()
        let allVisibleSelected = !visibleSelectableTaskIds.isEmpty && Set(visibleSelectableTaskIds).isSubset(of: selectedTaskIds)
        let selectedTaskObjects = snapshot.tasks.filter { selectedTaskIds.contains($0.id) }
        let batchWillComplete = selectedTaskObjects.contains { !$0.value.isCompleted }
        let batchWillAddMyDay = selectedTaskObjects.contains { !$0.value.isInMyDay(today: today) }
        let batchWillMarkImportant = selectedTaskObjects.contains { !$0.value.isImportant }

        return TaskListViewState(
            snapshot: snapshot,
            syncState: syncState,
            authSnapshot: authSnapshot,
            today: today,
            listTitlesById: listTitlesById,
            currentViewTags: currentViewTags,
            uncategorizedCount: uncategorizedCount,
            activeTasks: activeTasks,
            completedTasks: completedTasks,
            displayedActive: displayedActive,
            displayedCompleted: displayedCompleted,
            isTagGrouped: isTagGrouped,
            groupedTagBuckets: groupedTagBuckets,
            plannedBuckets: plannedBuckets,
            todayOverdueTargets: todayOverdueTargets,
            isEmpty: isEmpty,
            hasBanners: hasBanners,
            showListChip: showListChip,
            currentCustomList: currentCustomList,
            visibleSelectableTaskIds: visibleSelectableTaskIds,
            allVisibleSelected: allVisibleSelected,
            batchWillComplete: batchWillComplete,
            batchWillAddMyDay: batchWillAddMyDay,
            batchWillMarkImportant: batchWillMarkImportant
        )
    }

    var body: some View {
        let state = buildViewState()
        let withLifecycle = applyLifecycleModifiers(to: mainContent(state), state: state)
        return applyPresentationModifiers(to: withLifecycle, state: state)
    }

    private func mainContent(_ state: TaskListViewState) -> some View {
        let showsTagBar = !state.currentViewTags.isEmpty || tagFilter != .all
        return VStack(spacing: 0) {
            if isMultiSelectMode {
                multiSelectBar(
                    lists: state.snapshot.lists,
                    visibleSelectableTaskIds: state.visibleSelectableTaskIds,
                    allVisibleSelected: state.allVisibleSelected,
                    batchWillComplete: state.batchWillComplete,
                    batchWillAddMyDay: state.batchWillAddMyDay,
                    batchWillMarkImportant: state.batchWillMarkImportant,
                    today: state.today
                )
            }

            if showsTagBar {
                tagFilterBar(
                    currentViewTags: state.currentViewTags,
                    uncategorizedCount: state.uncategorizedCount
                )
            }

            taskListView(state, showsTagBar: showsTagBar)
        }
    }

    private func taskListView(_ state: TaskListViewState, showsTagBar: Bool) -> some View {
        List(selection: $selection) {
            taskListSections(state)
        }
        .macTaskListStyle(showsTagBar: showsTagBar)
        .focused($isTaskListFocused)
        .overlay {
            if state.isEmpty && !state.hasBanners {
                emptyState
            }
        }
        .macBottomSafeAreaBar {
            quickAddBar
                .padding(.horizontal, 14)
                .padding(.bottom, 10)
        }
        .navigationTitle(filter.displayTitle(lists: state.snapshot.lists))
        .navigationSubtitle("\(state.activeTasks.count) 项未完成")
        .toolbar {
            listToolbar(state)
        }
    }

    @ViewBuilder
    private func taskListSections(_ state: TaskListViewState) -> some View {
        if state.hasBanners {
            Section {
                bannersSection(
                    authSnapshot: state.authSnapshot,
                    syncState: state.syncState
                )
                .listRowSeparator(.hidden)
            }
        }

        if !state.todayOverdueTargets.isEmpty {
            Section {
                HStack(spacing: 10) {
                    Label("有 \(state.todayOverdueTargets.count) 项已逾期", systemImage: "calendar.badge.exclamationmark")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(MacRowTint(color: TodoColors.overdueRed))
                    Spacer()
                    Button("全部顺延到今天") {
                        rescheduleOverdueToToday(state.todayOverdueTargets)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .accessibilityIdentifier("mac_overdue_reschedule_today")

                    Button("全部清除截止日期") {
                        requestClearOverdueDueDates(state.todayOverdueTargets)
                    }
                    .buttonStyle(.borderless)
                    .controlSize(.small)
                    .accessibilityIdentifier("mac_overdue_clear_due_date")
                }
                .padding(.vertical, 2)
            }
        }

        if state.isEmpty {
            if state.hasBanners {
                emptyState
                    .padding(.vertical, 28)
                    .listRowSeparator(.hidden)
            }
        } else if filter == .planned {
            ForEach(state.plannedBuckets) { bucket in
                plannedBucketSection(
                    bucket,
                    listTitlesById: state.listTitlesById,
                    showListChip: state.showListChip,
                    deferredTaskErrors: state.snapshot.deferredTaskErrors
                )
            }
        } else if state.isTagGrouped && !state.groupedTagBuckets.isEmpty {
            ForEach(state.groupedTagBuckets) { bucket in
                tagGroupedBucketSection(
                    bucket,
                    listTitlesById: state.listTitlesById,
                    showListChip: state.showListChip,
                    deferredTaskErrors: state.snapshot.deferredTaskErrors
                )
            }
        } else {
            Section {
                ForEach(state.displayedActive) { task in
                    taskRow(
                        task,
                        listTitlesById: state.listTitlesById,
                        showListChip: state.showListChip,
                        showMyDayBadge: filter != .today,
                        displayedSlice: state.displayedActive,
                        plannedHorizon: nil,
                        deferredReason: state.snapshot.deferredTaskErrors[task.id]
                    )
                }
            }
        }

        if !state.displayedCompleted.isEmpty {
            completedTasksSection(
                displayedCompleted: state.displayedCompleted,
                listTitlesById: state.listTitlesById,
                showListChip: state.showListChip,
                deferredTaskErrors: state.snapshot.deferredTaskErrors
            )
        }
    }

    @ToolbarContentBuilder
    private func listToolbar(_ state: TaskListViewState) -> some ToolbarContent {
        let repo = container.repository
        ToolbarItemGroup(placement: .primaryAction) {
            if filter == .today {
                Button {
                    isSuggestionsPopoverPresented.toggle()
                } label: {
                    Label("今日建议", systemImage: "lightbulb")
                }
                .help("从其他清单挑选今日待办")
                .popover(isPresented: $isSuggestionsPopoverPresented, arrowEdge: .bottom) {
                    MacMyDaySuggestionsPopover(
                        tasks: state.snapshot.tasks,
                        lists: state.snapshot.lists,
                        myDayStrategy: myDayStrategy
                    ) { task in
                        _ = repo.toggleTaskMyDay(taskId: task.id)
                    }
                }

                Menu {
                    Picker("我的一天展示规则", selection: Binding(
                        get: { myDayStrategy },
                        set: { myDayStrategyRaw = $0.rawValue }
                    )) {
                        ForEach(MyDayDisplayStrategy.allCases) { strategy in
                            Text(strategy.displayTitle).tag(strategy)
                        }
                    }
                } label: {
                    Label(myDayStrategy.shortTitle, systemImage: "slider.horizontal.3")
                }
                .help("切换「我的一天」展示规则")
                .accessibilityIdentifier("mac_myday_strategy_menu")
            }

            if !state.visibleSelectableTaskIds.isEmpty || isMultiSelectMode {
                Button {
                    if isMultiSelectMode {
                        exitMultiSelect()
                    } else {
                        isMultiSelectMode = true
                        selectedTaskIds.removeAll()
                    }
                } label: {
                    Label(isMultiSelectMode ? "取消多选" : "多选", systemImage: "checklist")
                }
                .help(isMultiSelectMode ? "退出多选模式" : "多选待办进行批量操作")
                .accessibilityIdentifier("mac_multiselect_button")
            }

            if let currentCustomList = state.currentCustomList {
                Menu {
                    Button("添加已有待办…") { isAddExistingSheetPresented = true }
                        .accessibilityIdentifier("mac_add_existing_button")
                    Divider()
                    Button("重命名清单") { onRenameList(currentCustomList) }
                    if state.authSnapshot.status == .authenticated {
                        Button("复制为共享清单…") { onCopyListToShared(currentCustomList) }
                    }
                    Divider()
                    Button("删除清单", role: .destructive) { onDeleteList(currentCustomList) }
                } label: {
                    Label("清单操作", systemImage: "ellipsis.circle")
                }
            }

            if filter != .planned {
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
            }

            Menu {
                Picker("排序方式", selection: $sortMode) {
                    ForEach(TodoSortMode.allCases, id: \.self) { mode in
                        Text(mode.label).tag(mode)
                    }
                }
            } label: {
                Label("排序", systemImage: "arrow.up.arrow.down")
            }
            .help("排序方式：\(sortMode.label)")

            if state.authSnapshot.status == .authenticated,
               let issue = MacSyncIssue(offline: container.isOffline, state: state.syncState, snapshot: state.snapshot) {
                MacSyncStatusButton(issue: issue, pendingCount: state.snapshot.pendingMutationCount) {
                    Task { await container.syncNow() }
                }
                .id(state.snapshot.activeUid)
            }

            Button {
                onToggleInspector()
            } label: {
                Label("详情栏", systemImage: "sidebar.right")
            }
            .help("显示或隐藏右侧详情栏 (⌥⌘I)")
        }
    }

    private func applyLifecycleModifiers<Content: View>(to content: Content, state: TaskListViewState) -> some View {
        content
            .onChange(of: quickAddFocusTrigger) { _, _ in
                isQuickAddFocused = true
            }
            .onChange(of: state.completedTasks.map(\.id)) { _, completedIds in
                coordinator.prune(
                    validCompletedTaskIds: Set(completedIds),
                    activeTaskIds: Set(state.activeTasks.map(\.id))
                )
            }
            .onAppear {
                viewMode = TodoTagHelper.viewMode(forKey: viewModeStorageKey)
            }
            .onChange(of: filter) { _, _ in
                tagFilter = .all
                activeGroupQuickAddId = nil
                groupQuickAddTitle = ""
                exitMultiSelect()
                isAddExistingSheetPresented = false
                viewMode = TodoTagHelper.viewMode(forKey: viewModeStorageKey)
            }
            .onChange(of: state.snapshot.activeUid) { _, _ in
                tagFilter = .all
                activeGroupQuickAddId = nil
                groupQuickAddTitle = ""
                exitMultiSelect()
                isAddExistingSheetPresented = false
                pendingClearOverdueTaskIds = nil
                coordinator.clearAll()
                externalCelebrationTriggers.removeAll()
            }
            .onChange(of: state.visibleSelectableTaskIds) { _, nextVisible in
                if isMultiSelectMode {
                    selectedTaskIds = selectedTaskIds.intersection(Set(nextVisible))
                }
            }
            .onExitCommand {
                if isMultiSelectMode && !isBatchDeleteConfirmPresented {
                    exitMultiSelect()
                }
            }
    }

    private func applyPresentationModifiers<Content: View>(to content: Content, state: TaskListViewState) -> some View {
        let repo = container.repository
        return content
            .confirmationDialog(
                batchDeleteDialogTitle,
                isPresented: $isBatchDeleteConfirmPresented,
                titleVisibility: .visible
            ) {
                Button("确认删除", role: .destructive) {
                    guard !isBatchActionRunning else { return }
                    let ids = Array(selectedTaskIds)
                    isBatchActionRunning = true
                    Task {
                        let count = await repo.batchDeleteTasksAsync(taskIds: ids)
                        isBatchActionRunning = false
                        if count > 0 { TodoFeedbackEngine.shared.playLightTap() }
                        exitMultiSelect()
                    }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("删除后将同步到其他设备，无法恢复。")
            }
            .sheet(isPresented: $isAddExistingSheetPresented) {
                if let currentCustomList = state.currentCustomList {
                    MacAddExistingTasksSheet(
                        targetList: currentCustomList,
                        tasks: state.snapshot.tasks,
                        lists: state.snapshot.lists
                    ) { ids in
                        guard !isBatchActionRunning else { return }
                        let targetId = currentCustomList.id
                        isBatchActionRunning = true
                        Task {
                            let count = await repo.batchMoveTasksToListAsync(taskIds: ids, targetListId: targetId)
                            isBatchActionRunning = false
                            if count > 0 { TodoFeedbackEngine.shared.playLightTap() }
                        }
                    }
                }
            }
            .confirmationDialog(
                clearOverdueDialogTitle,
                isPresented: isClearOverdueDialogPresented,
                titleVisibility: .visible
            ) {
                Button("确认清除") {
                    if let ids = pendingClearOverdueTaskIds {
                        executeClearOverdueDueDates(ids)
                    }
                    pendingClearOverdueTaskIds = nil
                }
                Button("取消", role: .cancel) {
                    pendingClearOverdueTaskIds = nil
                }
            } message: {
                Text("清除后待办仍保留在原清单中，不会删除，也可撤销。")
            }
    }

    @ViewBuilder
    private func multiSelectBar(
        lists: [TodoListItem],
        visibleSelectableTaskIds: [String],
        allVisibleSelected: Bool,
        batchWillComplete: Bool,
        batchWillAddMyDay: Bool,
        batchWillMarkImportant: Bool,
        today: Date
    ) -> some View {
        let repo = container.repository
        HStack(spacing: 8) {
            Text(selectedTaskIds.isEmpty ? "请选择待办" : "已选 \(selectedTaskIds.count) 项")
                .font(.subheadline.weight(.semibold))
            Button(allVisibleSelected ? "取消全选" : "全选 (\(visibleSelectableTaskIds.count))") {
                if allVisibleSelected {
                    selectedTaskIds.removeAll()
                } else {
                    selectedTaskIds = Set(visibleSelectableTaskIds)
                }
            }
            .buttonStyle(.borderless)
            .disabled(visibleSelectableTaskIds.isEmpty)
            .accessibilityIdentifier("mac_multiselect_select_all")

            Spacer()

            Button(batchWillComplete ? "标记完成" : "标为未完成") {
                guard !isBatchActionRunning else { return }
                let ids = Array(selectedTaskIds)
                let targetCompleted = batchWillComplete
                isBatchActionRunning = true
                Task {
                    let count = await repo.batchSetTasksCompletedAsync(taskIds: ids, completed: targetCompleted, today: today)
                    isBatchActionRunning = false
                    if count > 0 { TodoFeedbackEngine.shared.playLightTap() }
                    exitMultiSelect()
                }
            }
            .controlSize(.small)
            .disabled(selectedTaskIds.isEmpty || isBatchActionRunning)
            .accessibilityIdentifier("mac_batch_complete")

            Menu("移动到清单") {
                Button("收集箱") {
                    guard !isBatchActionRunning else { return }
                    let ids = Array(selectedTaskIds)
                    isBatchActionRunning = true
                    Task {
                        let count = await repo.batchMoveTasksToListAsync(taskIds: ids, targetListId: nil)
                        isBatchActionRunning = false
                        if count > 0 { TodoFeedbackEngine.shared.playLightTap() }
                        exitMultiSelect()
                    }
                }
                if !lists.isEmpty {
                    Divider()
                }
                ForEach(lists) { list in
                    Button(list.value.title) {
                        guard !isBatchActionRunning else { return }
                        let ids = Array(selectedTaskIds)
                        let targetId = list.id
                        isBatchActionRunning = true
                        Task {
                            let count = await repo.batchMoveTasksToListAsync(taskIds: ids, targetListId: targetId)
                            isBatchActionRunning = false
                            if count > 0 { TodoFeedbackEngine.shared.playLightTap() }
                            exitMultiSelect()
                        }
                    }
                }
            }
            .controlSize(.small)
            .disabled(selectedTaskIds.isEmpty || isBatchActionRunning)
            .accessibilityIdentifier("mac_batch_move")

            Button(batchWillAddMyDay ? "加入今天" : "移出今天") {
                guard !isBatchActionRunning else { return }
                let ids = Array(selectedTaskIds)
                let targetMyDay = batchWillAddMyDay
                isBatchActionRunning = true
                Task {
                    let count = await repo.batchSetTasksMyDayAsync(taskIds: ids, inMyDay: targetMyDay, today: today)
                    isBatchActionRunning = false
                    if count > 0 { TodoFeedbackEngine.shared.playLightTap() }
                    exitMultiSelect()
                }
            }
            .controlSize(.small)
            .disabled(selectedTaskIds.isEmpty || isBatchActionRunning)
            .accessibilityIdentifier("mac_batch_myday")

            Button(batchWillMarkImportant ? "标为重要" : "取消重要") {
                guard !isBatchActionRunning else { return }
                let ids = Array(selectedTaskIds)
                let targetImportant = batchWillMarkImportant
                isBatchActionRunning = true
                Task {
                    let count = await repo.batchSetTasksImportantAsync(taskIds: ids, important: targetImportant)
                    isBatchActionRunning = false
                    if count > 0 { TodoFeedbackEngine.shared.playLightTap() }
                    exitMultiSelect()
                }
            }
            .controlSize(.small)
            .disabled(selectedTaskIds.isEmpty || isBatchActionRunning)
            .accessibilityIdentifier("mac_batch_important")

            Button("删除", role: .destructive) {
                isBatchDeleteConfirmPresented = true
            }
            .controlSize(.small)
            .disabled(selectedTaskIds.isEmpty || isBatchActionRunning)
            .accessibilityIdentifier("mac_batch_delete")

            Button("取消") {
                exitMultiSelect()
            }
            .controlSize(.small)
            .accessibilityIdentifier("mac_multiselect_cancel")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(.bar)
        Divider()
    }

    @ViewBuilder
    private func tagFilterBar(
        currentViewTags: [TodoTagCount],
        uncategorizedCount: Int
    ) -> some View {
        let selectedTagKey = selectedTag.map { TodoTagHelper.tagKey($0) }.flatMap { $0.isEmpty ? nil : $0 }
        let chipsToRender: [TodoTagCount] = {
            if let selectedTag,
               let selectedTagKey,
               !currentViewTags.contains(where: { TodoTagHelper.tagKey($0.label) == selectedTagKey })
            {
                return [TodoTagCount(label: selectedTag, count: 0)] + currentViewTags
            }
            return currentViewTags
        }()
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                macTagFilterChip(title: "全部", dotColor: nil, isSelected: tagFilter == .all) {
                    tagFilter = .all
                }
                if uncategorizedCount > 0 || tagFilter == .uncategorized {
                    macTagFilterChip(
                        title: "未分类 \(uncategorizedCount)",
                        dotColor: nil,
                        isSelected: tagFilter == .uncategorized
                    ) {
                        tagFilter = tagFilter == .uncategorized ? .all : .uncategorized
                    }
                }
                ForEach(chipsToRender, id: \.label) { item in
                    let isSelected = selectedTagKey == TodoTagHelper.tagKey(item.label)
                    macTagFilterChip(
                        title: "#\(item.label) \(item.count)",
                        dotColor: TodoColors.tagAccentColor(for: item.label),
                        isSelected: isSelected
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

    @ViewBuilder
    private func plannedBucketSection(
        _ bucket: PlannedBucket,
        listTitlesById: [String: String],
        showListChip: Bool,
        deferredTaskErrors: [String: String]
    ) -> some View {
        Section {
            ForEach(bucket.tasks) { task in
                taskRow(
                    task,
                    listTitlesById: listTitlesById,
                    showListChip: showListChip,
                    showMyDayBadge: true,
                    displayedSlice: bucket.tasks,
                    plannedHorizon: bucket.horizon,
                    deferredReason: deferredTaskErrors[task.id]
                )
            }
        } header: {
            HStack(spacing: 8) {
                Text(bucket.horizon.label)
                    .foregroundStyle(bucket.horizon == .overdue ? TodoColors.overdueRed : .secondary)
                Text("\(bucket.tasks.count)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                Spacer()
                if !bucket.overdueTargets.isEmpty {
                    Button("全部顺延到今天") {
                        rescheduleOverdueToToday(bucket.overdueTargets)
                    }
                    .buttonStyle(.borderless)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(TodoColors.overdueRed)
                    .accessibilityIdentifier("mac_overdue_reschedule_today")

                    Button("全部清除截止日期") {
                        requestClearOverdueDueDates(bucket.overdueTargets)
                    }
                    .buttonStyle(.borderless)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("mac_overdue_clear_due_date")
                }
            }
        }
    }

    @ViewBuilder
    private func tagGroupedBucketSection(
        _ bucket: TodoTagGroupBucket<TodoTaskItem>,
        listTitlesById: [String: String],
        showListChip: Bool,
        deferredTaskErrors: [String: String]
    ) -> some View {
        Section {
            if activeGroupQuickAddId == bucket.id {
                HStack(spacing: 8) {
                    SmartAddButton(container: container, text: $groupQuickAddTitle, origin: .personal(filter), preset: bucket.tag)
                    TextField(
                        bucket.tag.map { "添加到 #\($0)…" } ?? "添加未分类待办…",
                        text: $groupQuickAddTitle
                    )
                    .textFieldStyle(.plain)
                    .focused($focusedGroupQuickAdd)
                    .onSubmit {
                        submitGroupQuickAdd(bucket)
                    }
                    Button("添加") {
                        submitGroupQuickAdd(bucket)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(groupQuickAddTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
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

            ForEach(bucket.items) { task in
                taskRow(
                    task,
                    listTitlesById: listTitlesById,
                    showListChip: showListChip,
                    showMyDayBadge: filter != .today,
                    displayedSlice: bucket.items,
                    plannedHorizon: nil,
                    deferredReason: deferredTaskErrors[task.id]
                )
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

    @ViewBuilder
    private func completedTasksSection(
        displayedCompleted: [TodoTaskItem],
        listTitlesById: [String: String],
        showListChip: Bool,
        deferredTaskErrors: [String: String]
    ) -> some View {
        Section {
            if showCompleted {
                ForEach(displayedCompleted) { task in
                    taskRow(
                        task,
                        listTitlesById: listTitlesById,
                        showListChip: showListChip,
                        showMyDayBadge: filter != .today,
                        displayedSlice: displayedCompleted,
                        plannedHorizon: nil,
                        deferredReason: deferredTaskErrors[task.id]
                    )
                }
            }
        } header: {
            Button {
                withAnimation(.snappy) {
                    showCompleted.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .rotationEffect(.degrees(showCompleted ? 90 : 0))
                    Text("已完成")
                    Text("\(displayedCompleted.count)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                    Spacer()
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
    }

    @ViewBuilder
    private func macTagFilterChip(title: String, dotColor: Color?, isSelected: Bool, action: @escaping () -> Void) -> some View {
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

    @ViewBuilder
    private var quickAddBar: some View {
        let parsedPreview = TodoTagHelper.parseQuickAddTags(
            quickAddTitle,
            presetTags: selectedTag.map { [$0] } ?? []
        )
        let allWorkspaceTags = TodoTagHelper.availableTags(from: container.repository.snapshot.tasks)
        let trailingQuery = TodoTagHelper.detectTrailingTagQuery(quickAddTitle)
        let prefixTags = trailingQuery.map {
            TodoTagHelper.parseQuickAddTags(String(quickAddTitle[..<$0.tokenRange.lowerBound])).tags
        } ?? []
        let autocompleteTags: [String] = {
            guard isQuickAddFocused, let trailingQuery else { return [] }
            return TodoTagHelper.autocompleteCandidates(
                query: trailingQuery.query,
                existingTags: allWorkspaceTags,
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
                    .foregroundStyle(MacTodoFilterHelper.tint(for: filter))

                SmartAddButton(container: container, text: $quickAddTitle, origin: .personal(filter), preset: selectedTag)
                TextField("添加待办…", text: $quickAddTitle)
                    .textFieldStyle(.plain)
                    .focused($isQuickAddFocused)
                    .help("输入 #标签 为待办添加标签")
                    .onSubmit {
                        submitQuickAdd()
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
                        submitQuickAdd()
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 11)
            .macInputSurface(isFocused: isQuickAddFocused)
        }
    }

    private func submitQuickAdd() {
        let parsed = TodoTagHelper.parseQuickAddTags(
            quickAddTitle,
            presetTags: selectedTag.map { [$0] } ?? []
        )
        guard !parsed.title.isEmpty else { return }

        let targetListId: String? = {
            if case let .customList(id) = filter { return id }
            return nil
        }()
        let todayKey = TodoDateUtils.todayKey()
        let created = container.repository.createTask(
            title: parsed.title,
            listId: targetListId,
            important: filter == .important,
            dueDateKey: filter == .planned ? todayKey : nil,
            myDayDate: filter == .today ? todayKey : nil,
            tags: parsed.tags
        )
        if let created {
            TodoFeedbackEngine.shared.playLightTap()
            quickAddTitle = ""
            selection = .personalTask(created.id)
        }
    }

    private func submitGroupQuickAdd(_ bucket: TodoTagGroupBucket<TodoTaskItem>) {
        let parsed = TodoTagHelper.parseQuickAddTags(
            groupQuickAddTitle,
            presetTags: bucket.tag.map { [$0] } ?? []
        )
        guard !parsed.title.isEmpty else { return }

        let targetListId: String? = {
            if case let .customList(id) = filter { return id }
            return nil
        }()
        let todayKey = TodoDateUtils.todayKey()
        let created = container.repository.createTask(
            title: parsed.title,
            listId: targetListId,
            important: filter == .important,
            dueDateKey: filter == .planned ? todayKey : nil,
            myDayDate: filter == .today ? todayKey : nil,
            tags: parsed.tags
        )
        if let created {
            TodoFeedbackEngine.shared.playLightTap()
            groupQuickAddTitle = ""
            selection = .personalTask(created.id)
        }
    }

    @ViewBuilder
    private func taskRow(
        _ task: TodoTaskItem,
        listTitlesById: [String: String],
        showListChip: Bool,
        showMyDayBadge: Bool,
        displayedSlice: [TodoTaskItem],
        plannedHorizon: PlannedHorizon?,
        deferredReason: String?
    ) -> some View {
        let isLingering = coordinator.lingerStore.contains(task.id)
        let today = Date()
        let listTitle = showListChip ? task.value.listId.flatMap { listTitlesById[$0] } : nil
        let due = TodoDateUtils.formatDueDisplay(task.value.dueDateKey, today: today)
        let reminder = task.value.isReminderOn ? TodoDateUtils.formatReminderDisplay(task.value.reminderDateTime, now: today) : nil

        let isSelectedForBatch = selectedTaskIds.contains(task.id)
        HStack(spacing: 10) {
            if isMultiSelectMode {
                Image(systemName: isSelectedForBatch ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: MacTaskRowMetrics.checkboxSize))
                    .foregroundStyle(isSelectedForBatch ? TodoColors.accent : .secondary)
                    .frame(width: MacTaskRowMetrics.controlSize, height: MacTaskRowMetrics.controlSize)
            } else {
                TaskCompletionCheckbox(
                    isCompleted: task.value.isCompleted,
                    accentColor: MacTodoFilterHelper.tint(for: filter),
                    size: MacTaskRowMetrics.checkboxSize,
                    hitTargetSize: MacTaskRowMetrics.controlSize,
                    isImportant: task.value.isImportant,
                    celebrationStyle: .firework,
                    celebrationTrigger: externalCelebrationTriggers[task.id] ?? 0,
                    triggersCelebrationOnTap: false,
                    accessibilityLabel: task.value.isCompleted ? "取消完成" : "标记完成"
                ) {
                    toggleComplete(task, inSlice: displayedSlice, plannedHorizon: plannedHorizon)
                }
            }

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(task.value.title)
                        .strikethrough(task.value.isCompleted)
                        .foregroundStyle(task.value.isCompleted && !isLingering ? .secondary : .primary)
                        .lineLimit(2)

                    if deferredReason != nil {
                        Text("仅本机保留")
                            .font(.caption2.weight(.medium))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(MacRowTint(color: TodoColors.importantAmber).opacity(0.16), in: Capsule())
                            .foregroundStyle(MacRowTint(color: TodoColors.importantAmber))
                    }
                }

                let taskTags = TodoTagHelper.readTaskTags(task.value.tags)
                if due != nil || reminder != nil || listTitle != nil || (showMyDayBadge && task.value.isInMyDay(today: today)) || task.value.checklistTotal > 0 || task.value.recurrence != nil || (task.value.body?.content.isEmpty == false) || !taskTags.isEmpty {
                    HStack(spacing: 8) {
                        if showMyDayBadge && task.value.isInMyDay(today: today) {
                            Label("我的一天", systemImage: "sun.max")
                                .foregroundStyle(MacRowTint(color: TodoColors.todayGreen))
                        }
                        if let listTitle {
                            Label(listTitle, systemImage: "list.bullet")
                        }
                        if let due {
                            Label(due.label, systemImage: "calendar")
                                .foregroundStyle(MacRowTint(color: due.tone == .overdue ? TodoColors.overdueRed : .secondary))
                        }
                        if let reminder {
                            Label(reminder, systemImage: "bell")
                        }
                        if task.value.checklistTotal > 0 {
                            Label("\(task.value.checklistDone)/\(task.value.checklistTotal)", systemImage: "checklist")
                        }
                        if let rec = task.value.recurrence {
                            Label(rec.displayLabel, systemImage: "repeat")
                        }
                        if task.value.body?.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false {
                            Image(systemName: "note.text")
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
            }

            Spacer(minLength: 4)

            if !isMultiSelectMode {
                Button {
                    TodoFeedbackEngine.shared.playLightTap()
                    _ = container.repository.toggleTaskImportant(taskId: task.id)
                } label: {
                    MacTaskStarLabel(isImportant: task.value.isImportant)
                }
                .buttonStyle(.plain)
                .help(task.value.isImportant ? "取消重要" : "标为重要")
            }
        }
        .padding(.vertical, 5)
        .contentShape(Rectangle())
        .onTapGesture {
            if isMultiSelectMode {
                if isSelectedForBatch {
                    selectedTaskIds.remove(task.id)
                } else {
                    selectedTaskIds.insert(task.id)
                }
            }
        }
        .modifier(MacTaskRowHighlight(
            selected: isMultiSelectMode ? isSelectedForBatch : (selection == .personalTask(task.id)),
            focused: isTaskListFocused
        ))
        .draggable(isMultiSelectMode ? "" : "task:\(task.id)")
        .tag(MacTodoSelection.personalTask(task.id))
        .contextMenu {
            Button(task.value.isCompleted ? "标为未完成" : "标记完成") {
                toggleComplete(task, inSlice: displayedSlice, plannedHorizon: plannedHorizon)
            }
            Button(task.value.isImportant ? "取消重要" : "标为重要") {
                _ = container.repository.toggleTaskImportant(taskId: task.id)
            }
            Button(task.value.isInMyDay(today: today) ? "移出「我的一天」" : "加入「我的一天」") {
                _ = container.repository.toggleTaskMyDay(taskId: task.id, today: today)
            }
            Divider()
            Button("设为今天到期") {
                let key = TodoDateUtils.todayKey(today: today)
                _ = container.repository.updateTask(
                    taskId: task.id,
                    dueDateKey: .set(key)
                )
            }
            Button("设为明天到期") {
                let key = TodoDateUtils.tomorrowKey(today: today)
                _ = container.repository.updateTask(
                    taskId: task.id,
                    dueDateKey: .set(key)
                )
            }
            if let previousDueDateKey = task.value.dueDateKey {
                Button("清除截止日期") {
                    let originatingUid = container.repository.activeUid
                    if container.repository.updateTask(
                        taskId: task.id,
                        dueDateKey: .set(nil)
                    ) != nil {
                        onUndoPayload(UndoBannerPayload(
                            originatingUid: originatingUid,
                            message: "已清除「\(task.value.title)」的截止日期",
                            restoreAction: .dueDates([TaskDueDateUndoItem(taskId: task.id, previousDueDateKey: previousDueDateKey)])
                        ))
                    }
                }
            }
            Divider()
            Menu("移动到清单") {
                Button {
                    moveTaskToListWithUndo(task, targetListId: nil)
                } label: {
                    HStack {
                        Text("收集箱")
                        if task.value.listId == nil {
                            Image(systemName: "checkmark")
                        }
                    }
                }
                if !container.repository.snapshot.lists.isEmpty {
                    Divider()
                }
                ForEach(container.repository.snapshot.lists) { list in
                    Button {
                        moveTaskToListWithUndo(task, targetListId: list.id)
                    } label: {
                        HStack {
                            Text(list.value.title)
                            if task.value.listId == list.id {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
            }
            Divider()
            Button("多选") {
                isMultiSelectMode = true
                selectedTaskIds = [task.id]
            }
            Divider()
            Button("删除待办", role: .destructive) {
                deleteTask(task)
            }
        }
    }

    private func exitMultiSelect() {
        isMultiSelectMode = false
        selectedTaskIds.removeAll()
        isBatchDeleteConfirmPresented = false
    }

    private func moveTaskToListWithUndo(_ task: TodoTaskItem, targetListId: String?) {
        let previousListId = task.value.listId
        guard previousListId != targetListId else { return }
        let originatingUid = container.repository.activeUid
        if container.repository.updateTask(taskId: task.id, listId: .set(targetListId)) != nil {
            TodoFeedbackEngine.shared.playLightTap()
            let targetName = targetListId.flatMap { id in
                container.repository.snapshot.lists.first(where: { $0.id == id })?.value.title
            } ?? "收集箱"
            onUndoPayload(UndoBannerPayload(
                originatingUid: originatingUid,
                message: "已将「\(task.value.title)」移至「\(targetName)」",
                restoreAction: .movedList(taskId: task.id, previousListId: previousListId)
            ))
        }
    }

    private func rescheduleOverdueToToday(_ targets: [TodoTaskItem]) {
        guard !targets.isEmpty else { return }
        let originatingUid = container.repository.activeUid
        let todayKey = TodoDateUtils.todayKey()
        let changed = container.repository.batchUpdateOverdueDueDate(
            taskIds: targets.map(\.id),
            dueDateKey: todayKey
        )
        guard !changed.isEmpty else { return }
        TodoFeedbackEngine.shared.playLightTap()
        onUndoPayload(UndoBannerPayload(
            originatingUid: originatingUid,
            message: "已将 \(changed.count) 项已逾期任务顺延到今天",
            restoreAction: .dueDates(changed)
        ))
    }

    private func requestClearOverdueDueDates(_ targets: [TodoTaskItem]) {
        guard !targets.isEmpty else { return }
        if targets.count == 1 {
            executeClearOverdueDueDates([targets[0].id])
            return
        }
        pendingClearOverdueTaskIds = targets.map(\.id)
    }

    private func executeClearOverdueDueDates(_ taskIds: [String]) {
        guard !taskIds.isEmpty else { return }
        let originatingUid = container.repository.activeUid
        let changed = container.repository.batchUpdateOverdueDueDate(
            taskIds: taskIds,
            dueDateKey: nil
        )
        guard !changed.isEmpty else { return }
        TodoFeedbackEngine.shared.playLightTap()
        onUndoPayload(UndoBannerPayload(
            originatingUid: originatingUid,
            message: "已清除 \(changed.count) 项已逾期任务的截止日期",
            restoreAction: .dueDates(changed)
        ))
    }

    private func toggleComplete(
        _ task: TodoTaskItem,
        inSlice slice: [TodoTaskItem],
        plannedHorizon: PlannedHorizon?
    ) {
        let wasCompleted = task.value.isCompleted
        var capturedOutcome: TaskCompletionOutcome?
        coordinator.toggleComplete(
            task,
            inDisplayedSlice: slice,
            plannedHorizon: plannedHorizon,
            skipLinger: false,
            onToggleComplete: { target in
                let outcome = container.repository.toggleTaskCompletedWithOutcome(taskId: target.id)
                capturedOutcome = outcome
                if !wasCompleted, outcome?.task.value.isCompleted == true {
                    TodoFeedbackEngine.shared.playTaskCompleted()
                    externalCelebrationTriggers[target.id, default: 0] += 1
                } else {
                    TodoFeedbackEngine.shared.playTaskUncompleted()
                }
                return outcome
            },
            onUndoStatus: { taskId, previousStatus, spawnedChildId in
                TodoFeedbackEngine.shared.playTaskUncompleted()
                _ = container.repository.undoStatusTransition(
                    taskId: taskId,
                    previousStatus: previousStatus,
                    spawnedChildId: spawnedChildId
                )
            }
        )

        if !wasCompleted, let outcome = capturedOutcome, outcome.task.value.isCompleted {
            let message = outcome.spawnedNextId == nil
                ? "已完成「\(task.value.title)」"
                : "已完成「\(task.value.title)」并已生成下一期"
            onUndoPayload(UndoBannerPayload(
                originatingUid: container.repository.activeUid,
                message: message,
                restoreAction: .status(
                    taskId: task.id,
                    previousStatus: task.value.status,
                    spawnedChildId: outcome.spawnedNextId
                )
            ))
        }
    }

    private func deleteTask(_ task: TodoTaskItem) {
        coordinator.discardLinger(taskId: task.id)
        if container.repository.deleteTask(taskId: task.id) {
            if selection == .personalTask(task.id) {
                selection = nil
            }
            onUndoPayload(UndoBannerPayload(
                originatingUid: container.repository.activeUid,
                message: "已删除「\(task.value.title)」",
                restoreAction: .deletedTask(task)
            ))
        }
    }

    @ViewBuilder
    private func bannersSection(
        authSnapshot: AuthSnapshot,
        syncState: SyncUiState
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if authSnapshot.status == .reauthRequired {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(TodoColors.overdueRed)
                    Text(authSnapshot.errorMessage ?? "登录状态已过期，请重新授权以恢复云端同步。")
                        .font(.caption)
                    Spacer()
                    Button("打开账号设置") {
                        settingsNavigation?.select(.account)
                        openSettings()
                    }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                }
            }

            ForEach(syncState.notices) { notice in
                HStack(spacing: 8) {
                    Image(systemName: notice.kind == .conflict ? "arrow.triangle.merge" : "exclamationmark.circle")
                        .foregroundStyle(notice.kind == .conflict ? TodoColors.importantAmber : TodoColors.overdueRed)
                    Text(notice.message)
                        .font(.caption)
                    Spacer()
                    Button("知道了") { container.repository.clearSyncNotices() }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                }
            }
        }
        .padding(10)
        .background(.quaternary.opacity(0.4), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private var emptyState: some View {
        let searching = !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let filtered = tagFilter != .all
        return VStack(spacing: 10) {
            Image(systemName: searching ? "magnifyingglass" : filtered ? "tag" : filter.symbolName)
                .font(.system(size: 38, weight: .light))
                .foregroundStyle(searching || filtered ? Color.secondary : MacTodoFilterHelper.tint(for: filter))
                .accessibilityHidden(true)
            Text(searching ? "未找到匹配的待办" : filtered ? "该标签下暂无待办" : emptyTitle)
                .font(.title2.weight(.semibold))
            if searching {
                Button("清除搜索") { searchText = "" }
            } else if filtered {
                Button("清除标签筛选") { tagFilter = .all }
            } else {
                Text("在下方输入待办，按回车键添加")
                    .foregroundStyle(.secondary)
                if case .customList = filter {
                    Button("添加已有待办") {
                        isAddExistingSheetPresented = true
                    }
                    .padding(.top, 4)
                    .accessibilityIdentifier("mac_empty_add_existing_button")
                }
            }
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
    }

    private var emptyTitle: String {
        switch filter {
        case .today: return "今日暂无待办"
        case .important: return "暂无重要待办"
        case .planned: return "暂无计划内待办"
        case .inbox: return "收集箱为空"
        case .all: return "还没有任何待办"
        case .customList: return "此清单暂无待办"
        }
    }

}

private struct MacMyDaySuggestionsPopover: View {
    let tasks: [TodoTaskItem]
    let lists: [TodoListItem]
    let myDayStrategy: MyDayDisplayStrategy
    let onAddToMyDay: (TodoTaskItem) -> Void

    var body: some View {
        let today = Date()
        let listTitles = Dictionary(lists.map { ($0.id, $0.value.title) }, uniquingKeysWith: { _, latest in latest })
        let candidates = MyDaySuggestionsBuilder.build(tasks: tasks, today: today, myDayStrategy: myDayStrategy).flattened

        VStack(alignment: .leading, spacing: 10) {
            Text("今日建议")
                .font(.headline)
            if candidates.isEmpty {
                Text(MyDaySuggestionsBuilder.emptyMessage(for: myDayStrategy))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 12)
                    .padding(.trailing, 14)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 8) {
                        ForEach(candidates.prefix(20)) { task in
                            HStack(spacing: 8) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(task.value.title)
                                        .lineLimit(1)
                                    if let listName = task.value.listId.flatMap({ listTitles[$0] }) {
                                        Text(listName)
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                Spacer()
                                Button {
                                    TodoFeedbackEngine.shared.playLightTap()
                                    onAddToMyDay(task)
                                } label: {
                                    Image(systemName: "plus.circle.fill")
                                        .foregroundStyle(TodoColors.accent)
                                        .frame(width: 22, height: 22)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.borderless)
                                .accessibilityLabel("将「\(task.value.title)」加入我的一天")
                            }
                            Divider()
                        }
                    }
                    .padding(.trailing, 16)
                }
                .modifier(SuggestionScrollFade())
                .padding(.trailing, 4)
                .frame(maxHeight: 280)
            }
        }
        .padding([.leading, .vertical], 14)
        .frame(width: 320)
    }
}

private struct SuggestionScrollFade: ViewModifier {
    private struct Fade: Equatable {
        var top: CGFloat = 0
        var bottom: CGFloat = 0
    }

    @State private var fade = Fade()
    private let depth: CGFloat = 16

    func body(content: Content) -> some View {
        content
            .onScrollGeometryChange(for: Fade.self) { geometry in
                guard geometry.contentSize.height > geometry.containerSize.height else { return Fade() }
                let visible = geometry.visibleRect
                return Fade(
                    top: min(depth, max(0, visible.minY)),
                    bottom: min(depth, max(0, geometry.contentSize.height - visible.maxY))
                )
            } action: { _, value in
                fade = value
            }
            .mask {
                HStack(spacing: 0) {
                    VStack(spacing: 0) {
                        LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom)
                            .frame(height: fade.top)
                        Color.black
                        LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
                            .frame(height: fade.bottom)
                    }
                    // Keep the native scroller opaque, including in overlay mode.
                    Color.black.frame(width: 16)
                }
            }
    }
}

enum MacSyncIssue: Equatable {
    case offline
    case failed(String)
    case deferred(String)

    init?(offline: Bool, state: SyncUiState, snapshot: TodoUiSnapshot) {
        if offline {
            self = .offline
        } else if state.isSyncing {
            return nil
        } else if let error = state.lastError {
            self = .failed(error)
        } else if let reason = snapshot.deferredTaskErrors.values.first {
            self = .deferred(reason)
        } else {
            return nil
        }
    }

    var title: String {
        switch self {
        case .offline: "当前离线"
        case .failed: "云端同步失败"
        case .deferred: "部分待办尚未同步"
        }
    }

    var detail: String {
        switch self {
        case .offline: "网络恢复后会自动同步。"
        case .failed(let message), .deferred(let message): message
        }
    }
}

private struct MacSyncStatusButton: View {
    let issue: MacSyncIssue
    let pendingCount: Int
    let retry: () -> Void
    @State private var isPresented = false

    var body: some View {
        Button {
            isPresented.toggle()
        } label: {
            Label(issue.title, systemImage: issue == .offline ? "icloud.slash" : "exclamationmark.icloud")
                .foregroundStyle(issue == .offline ? Color.secondary : TodoColors.importantAmber)
        }
        .help("\(issue.title)，点击查看详情")
        .popover(isPresented: $isPresented, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: 10) {
                Text(issue.title)
                    .font(.headline)
                if pendingCount > 0 {
                    Text("有 \(pendingCount) 项更改已保存在本机，等待同步。")
                }
                Text(issue.detail)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .lineLimit(8)
                    .help(issue.detail)
                if issue != .offline {
                    Button("重试同步") {
                        isPresented = false
                        retry()
                    }
                    .frame(maxWidth: .infinity, alignment: .trailing)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .padding(16)
            .frame(width: 300, alignment: .leading)
        }
    }
}
