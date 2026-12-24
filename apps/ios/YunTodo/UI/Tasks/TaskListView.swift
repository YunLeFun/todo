import SwiftUI
#if canImport(WidgetKit)
import WidgetKit
#endif

struct TaskListView: View {
    @Environment(TodoAppContainer.self) private var container
    let filter: TodoFilter
    let snapshot: TodoUiSnapshot
    let syncState: SyncUiState
    let authSnapshot: AuthSnapshot
    @Binding var sortMode: TodoSortMode
    let showSidebarTrigger: Bool
    let onOpenOverview: () -> Void
    let onOpenAccountSheet: () -> Void
    let onOpenSuggestions: () -> Void
    let onSyncNow: () async -> Void
    let onDismissSyncNotices: () -> Void
    let onToggleComplete: (TodoTaskItem) -> TaskCompletionOutcome?
    let onUndoStatus: (_ taskId: String, _ previousStatus: TodoStatus, _ spawnedChildId: String?) -> Void
    let onToggleImportant: (TodoTaskItem) -> Void
    let onToggleMyDay: (TodoTaskItem) -> Void
    let onDeleteTask: (TodoTaskItem) -> Void
    let onSelectTask: (TodoTaskItem) -> Void
    let onQuickAdd: (_ title: String, _ listId: String?, _ important: Bool, _ dueDateKey: String?, _ myDayDate: String?, _ tags: [String]) -> Bool
    let onRenameCustomList: ((_ listId: String) -> Void)?
    let onDeleteCustomList: ((_ listId: String) -> Void)?
    var onCopyCustomListToShared: ((_ listId: String) -> Void)? = nil
    var onMoveTasks: ((_ orderedTasks: [TodoTaskItem], _ fromOffsets: IndexSet, _ toOffset: Int) -> Void)? = nil
    var onMoveTaskToList: ((_ task: TodoTaskItem, _ targetListId: String?) -> Void)? = nil
    var onUpdateTaskDueDate: ((_ task: TodoTaskItem, _ dueDateKey: String?) -> Void)? = nil
    var onBatchOverdueDueDate: ((_ taskIds: [String], _ dueDateKey: String?) -> Void)? = nil

    @State private var showCompleted: Bool = false
    @State private var tagFilter: TodoTagFilter = .all
    @State private var viewMode: TodoTaskViewMode = .flat
    @State private var activeGroupQuickAddId: String? = nil
    @State private var groupQuickAddTitle: String = ""
    @State private var editMode: EditMode = .inactive
    @State private var isMultiSelectMode: Bool = false
    @State private var selectedTaskIds: Set<String> = []
    @State private var isBatchMoveSheetPresented: Bool = false
    @State private var isBatchDeleteConfirmPresented: Bool = false
    @State private var isBatchActionRunning: Bool = false
    @State private var isAddExistingSheetPresented: Bool = false
    @State private var pendingClearOverdueTaskIds: [String]? = nil
    @State private var coordinator = TaskCompletionCoordinator()
    @State private var externalCelebrationTriggers: [String: Int] = [:]
    @FocusState private var focusedGroupQuickAdd: Bool
    @AppStorage(MyDayDisplayStrategyStorageKeys.preferenceKey, store: TodoConfig.sharedDefaults)
    private var myDayStrategyRaw: String = MyDayDisplayStrategy.includeOverdue.rawValue
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOverEnabled

    private struct PlannedDisplayBucket: Identifiable {
        let horizon: PlannedHorizon
        let tasks: [TodoTaskItem]
        let overdueTargets: [TodoTaskItem]
        var id: PlannedHorizon { horizon }
    }

    private struct TaskListViewState {
        let today: Date
        let currentViewTags: [TodoTagCount]
        let allWorkspaceTags: [String]
        let uncategorizedCount: Int
        let activeTasks: [TodoTaskItem]
        let completedTasks: [TodoTaskItem]
        let displayedActiveTasks: [TodoTaskItem]
        let displayedCompletedTasks: [TodoTaskItem]
        let isTagGrouped: Bool
        let groupedTagBuckets: [TodoTagGroupBucket<TodoTaskItem>]
        let plannedDisplayedBuckets: [PlannedDisplayBucket]
        let todayOverdueTargets: [TodoTaskItem]
        let hasVisibleActiveTasks: Bool
        let visibleSelectableTaskIds: [String]
        let allVisibleSelected: Bool
        let batchWillComplete: Bool
        let batchWillAddMyDay: Bool
        let batchWillMarkImportant: Bool
        let activeCustomList: TodoListItem?
        let listTitlesById: [String: String]
        let showListChip: Bool
        let showMyDayBadge: Bool
        let cardSubtitle: String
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
        let today = Date()
        let routeFiltered = filter.filterTasks(snapshot.tasks, today: today, myDayStrategy: myDayStrategy)
        let currentViewTags = TodoTagHelper.tagCountsFromLists(routeFiltered.map(\.value.tags))
        let allWorkspaceTags = TodoTagHelper.availableTags(from: snapshot.tasks)
        let uncategorizedCount = routeFiltered.filter {
            !$0.value.isCompleted && TodoTagHelper.readTaskTags($0.value.tags).isEmpty
        }.count
        let filtered: [TodoTaskItem] = {
            switch tagFilter {
            case .all:
                return routeFiltered
            case .uncategorized:
                return routeFiltered.filter { TodoTagHelper.readTaskTags($0.value.tags).isEmpty }
            case .tag(let raw):
                let tagKey = TodoTagHelper.tagKey(raw)
                guard !tagKey.isEmpty else { return routeFiltered }
                return routeFiltered.filter { task in
                    TodoTagHelper.readTaskTags(task.value.tags).contains {
                        TodoTagHelper.tagKey($0) == tagKey
                    }
                }
            }
        }()
        let activeTasks = sortMode.sortTasks(filtered.filter { !$0.value.isCompleted })
        let completedTasks = filtered.filter(\.value.isCompleted)
        let allTasksById = Dictionary(snapshot.tasks.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let displayedActiveTasks = coordinator.lingerStore.displayedActiveTasks(
            baseActive: activeTasks,
            allTasksById: allTasksById,
            plannedHorizon: nil,
            matchAnyHorizon: true
        )
        let displayedCompletedTasks = coordinator.lingerStore.displayedCompletedTasks(baseCompleted: completedTasks)
        let isTagGrouped = filter != .planned && viewMode == .byTag
        let groupedTagBuckets: [TodoTagGroupBucket<TodoTaskItem>] = isTagGrouped
            ? TodoTagHelper.groupTasksByTag(
                displayedActiveTasks,
                tagsForItem: \.value.tags,
                tagFilter: tagFilter
            )
            : []
        let plannedDisplayedBuckets: [PlannedDisplayBucket] = filter == .planned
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
                return PlannedDisplayBucket(horizon: horizon, tasks: displayedBucket, overdueTargets: overdueTargets)
            }
            : []
        let todayOverdueTargets: [TodoTaskItem] = (filter == .today && myDayStrategy == .includeOverdue)
            ? activeTasks.filter {
                !coordinator.lingerStore.contains($0.id)
                    && TodoDateUtils.bucketForDueDate($0.value.dueDateKey, today: today) == .overdue
            }
            : []
        let hasVisibleActiveTasks = filter == .planned ? !plannedDisplayedBuckets.isEmpty : !displayedActiveTasks.isEmpty
        let visibleSelectableTaskIds: [String] = {
            var ids: [String] = []
            if filter == .planned {
                ids.append(contentsOf: plannedDisplayedBuckets.flatMap { $0.tasks.map(\.id) })
            } else if isTagGrouped && !groupedTagBuckets.isEmpty {
                ids.append(contentsOf: groupedTagBuckets.flatMap { $0.items.map(\.id) })
            } else {
                ids.append(contentsOf: displayedActiveTasks.map(\.id))
            }
            if showCompleted {
                ids.append(contentsOf: displayedCompletedTasks.map(\.id))
            }
            return Array(NSOrderedSet(array: ids)) as? [String] ?? ids
        }()
        let allVisibleSelected = !visibleSelectableTaskIds.isEmpty && Set(visibleSelectableTaskIds).isSubset(of: selectedTaskIds)
        let selectedTaskObjects = snapshot.tasks.filter { selectedTaskIds.contains($0.id) }
        let batchWillComplete = selectedTaskObjects.contains { !$0.value.isCompleted }
        let batchWillAddMyDay = selectedTaskObjects.contains { !$0.value.isInMyDay(today: today) }
        let batchWillMarkImportant = selectedTaskObjects.contains { !$0.value.isImportant }
        let activeCustomList: TodoListItem? = {
            if case let .customList(listId) = filter {
                return snapshot.lists.first { $0.id == listId }
            }
            return nil
        }()
        let listTitlesById = Dictionary(snapshot.lists.map { ($0.id, $0.value.title) }, uniquingKeysWith: { _, latest in latest })
        let showListChip: Bool = {
            if case .customList = filter { return false }
            return true
        }()
        let showMyDayBadge: Bool = (filter != .today)
        let cardSubtitle: String = {
            let base = "\(activeTasks.count) 项待处理"
            return sortMode == .default ? base : "\(base) · \(sortMode.label)"
        }()

        return TaskListViewState(
            today: today,
            currentViewTags: currentViewTags,
            allWorkspaceTags: allWorkspaceTags,
            uncategorizedCount: uncategorizedCount,
            activeTasks: activeTasks,
            completedTasks: completedTasks,
            displayedActiveTasks: displayedActiveTasks,
            displayedCompletedTasks: displayedCompletedTasks,
            isTagGrouped: isTagGrouped,
            groupedTagBuckets: groupedTagBuckets,
            plannedDisplayedBuckets: plannedDisplayedBuckets,
            todayOverdueTargets: todayOverdueTargets,
            hasVisibleActiveTasks: hasVisibleActiveTasks,
            visibleSelectableTaskIds: visibleSelectableTaskIds,
            allVisibleSelected: allVisibleSelected,
            batchWillComplete: batchWillComplete,
            batchWillAddMyDay: batchWillAddMyDay,
            batchWillMarkImportant: batchWillMarkImportant,
            activeCustomList: activeCustomList,
            listTitlesById: listTitlesById,
            showListChip: showListChip,
            showMyDayBadge: showMyDayBadge,
            cardSubtitle: cardSubtitle
        )
    }

    var body: some View {
        let state = buildViewState()
        let withLifecycle = applyLifecycleModifiers(to: taskListView(state), state: state)
        return applyPresentationModifiers(to: withLifecycle, state: state)
    }

    private func taskListView(_ state: TaskListViewState) -> some View {
        List {
            taskListSections(state)
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(.compact)
        .scrollDismissesKeyboard(.interactively)
        .environment(\.editMode, $editMode)
        .refreshable {
            await onSyncNow()
        }
        .bottomComposerBar {
            bottomBarContent(state)
        }
        .navigationTitle(navigationTitle)
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            listToolbar(state)
        }
    }

    @ViewBuilder
    private func taskListSections(_ state: TaskListViewState) -> some View {
        Section {
            ViewThemeHeaderCard(
                title: headerSubtitle,
                subtitle: state.cardSubtitle,
                systemImage: themeSymbol,
                tint: themeTint
            )
            .listRowInsets(EdgeInsets(top: 12, leading: 16, bottom: 12, trailing: 16))
            .listRowSeparator(.hidden)
            .listRowBackground(themeTint.opacity(0.10))
            .moveDisabled(true)
            .deleteDisabled(true)
        }

        if syncState.lastError != nil || !syncState.notices.isEmpty || authSnapshot.status == .reauthRequired {
            Section {
                SyncBannerView(
                    authSnapshot: authSnapshot,
                    syncState: syncState,
                    onOpenAccount: onOpenAccountSheet,
                    onRetry: {
                        Task {
                            await onSyncNow()
                        }
                    },
                    onDismiss: onDismissSyncNotices
                )
                .listRowInsets(EdgeInsets(top: 10, leading: 14, bottom: 10, trailing: 14))
                .listRowSeparator(.hidden)
                .moveDisabled(true)
                .deleteDisabled(true)
            }
        }

        if !state.currentViewTags.isEmpty || tagFilter != .all {
            tagFilterSection(state)
        }

        if !state.todayOverdueTargets.isEmpty {
            Section {
                HStack(spacing: 10) {
                    Label("有 \(state.todayOverdueTargets.count) 项已逾期", systemImage: "calendar.badge.exclamationmark")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(TodoColors.overdueRed)
                    Spacer()
                    Menu {
                        Button("全部顺延到今天", systemImage: "calendar") {
                            onBatchOverdueDueDate?(state.todayOverdueTargets.map(\.id), TodoDateUtils.todayKey(today: state.today))
                        }
                        Button("全部清除截止日期", systemImage: "calendar.badge.minus") {
                            requestClearOverdueDueDates(state.todayOverdueTargets)
                        }
                    } label: {
                        Label("批量处理", systemImage: "ellipsis.circle")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(TodoColors.overdueRed)
                    }
                    .accessibilityIdentifier("ios_today_overdue_batch_menu")
                }
                .padding(.vertical, 2)
                .moveDisabled(true)
                .deleteDisabled(true)
            }
        }

        if !state.hasVisibleActiveTasks && state.displayedCompletedTasks.isEmpty {
            Section {
                ContentUnavailableView {
                    let emptyHeader: (String, String) = {
                        switch tagFilter {
                        case .uncategorized:
                            return ("「未分类」下暂无待办", "tag")
                        case .tag(let tag):
                            return ("标签「#\(tag)」下暂无待办", "tag")
                        case .all:
                            return (emptyTitle, emptySymbol)
                        }
                    }()
                    Label(emptyHeader.0, systemImage: emptyHeader.1)
                } description: {
                    Text(tagFilter != .all ? "清除标签筛选，或在下方新建带该标签的待办。" : emptyDescription)
                } actions: {
                    if tagFilter != .all {
                        Button("清除标签筛选") {
                            tagFilter = .all
                        }
                        .buttonStyle(.bordered)
                    } else if state.activeCustomList != nil {
                        Button("添加已有待办") {
                            isAddExistingSheetPresented = true
                        }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("ios_empty_add_existing_button")
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 32)
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .moveDisabled(true)
                .deleteDisabled(true)
            }
        } else if filter == .planned {
            ForEach(state.plannedDisplayedBuckets) { bucket in
                plannedBucketSection(
                    bucket,
                    listTitlesById: state.listTitlesById,
                    showListChip: state.showListChip,
                    showMyDayBadge: state.showMyDayBadge,
                    today: state.today
                )
            }
        } else if state.isTagGrouped && !state.groupedTagBuckets.isEmpty {
            ForEach(state.groupedTagBuckets) { bucket in
                tagGroupedBucketSection(bucket, state: state)
            }
        } else if !state.displayedActiveTasks.isEmpty {
            Section {
                ForEach(state.displayedActiveTasks) { task in
                    taskRow(
                        task,
                        listTitlesById: state.listTitlesById,
                        showListChip: state.showListChip,
                        showMyDayBadge: state.showMyDayBadge,
                        displayedSlice: state.displayedActiveTasks,
                        plannedHorizon: nil
                    )
                    .moveDisabled(isMultiSelectMode || sortMode != .manual || !coordinator.lingerStore.isEmpty || tagFilter != .all)
                }
                .onMove { offsets, destination in
                    sortMode = .manual
                    onMoveTasks?(state.activeTasks, offsets, destination)
                }
            }
        }

        if !state.completedTasks.isEmpty {
            Section {
                if showCompleted {
                    ForEach(state.displayedCompletedTasks) { task in
                        taskRow(
                            task,
                            listTitlesById: state.listTitlesById,
                            showListChip: state.showListChip,
                            showMyDayBadge: state.showMyDayBadge,
                            displayedSlice: state.displayedCompletedTasks,
                            plannedHorizon: nil
                        )
                        .modifier(TaskCompletedLandedRowModifier(coordinator: coordinator, taskId: task.id))
                        .moveDisabled(true)
                    }
                }
            } header: {
                TaskCompletedSectionHeaderView(
                    coordinator: coordinator,
                    count: state.completedTasks.count,
                    showCompleted: showCompleted
                ) {
                    withAnimation(.default) {
                        showCompleted.toggle()
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func tagFilterSection(_ state: TaskListViewState) -> some View {
        let selectedTagKey = selectedTag.map { TodoTagHelper.tagKey($0) }.flatMap { $0.isEmpty ? nil : $0 }
        let chipsToRender: [TodoTagCount] = {
            if let selectedTag,
               let selectedTagKey,
               !state.currentViewTags.contains(where: { TodoTagHelper.tagKey($0.label) == selectedTagKey })
            {
                return [TodoTagCount(label: selectedTag, count: 0)] + state.currentViewTags
            }
            return state.currentViewTags
        }()
        Section {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    TaskTagFilterChip(title: "全部", dotColor: nil, isSelected: tagFilter == .all) {
                        tagFilter = .all
                    }
                    if state.uncategorizedCount > 0 || tagFilter == .uncategorized {
                        TaskTagFilterChip(
                            title: "未分类 \(state.uncategorizedCount)",
                            dotColor: nil,
                            isSelected: tagFilter == .uncategorized
                        ) {
                            tagFilter = tagFilter == .uncategorized ? .all : .uncategorized
                            if tagFilter != .all && editMode == .active {
                                editMode = .inactive
                            }
                        }
                    }
                    ForEach(chipsToRender, id: \.label) { item in
                        let isSelected = selectedTagKey == TodoTagHelper.tagKey(item.label)
                        TaskTagFilterChip(
                            title: "#\(item.label) \(item.count)",
                            dotColor: TodoColors.tagAccentColor(for: item.label),
                            isSelected: isSelected
                        ) {
                            if isSelected {
                                tagFilter = .all
                            } else {
                                tagFilter = .tag(item.label)
                                if editMode == .active {
                                    editMode = .inactive
                                }
                            }
                        }
                    }
                }
                .padding(.vertical, 4)
            }
            .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .moveDisabled(true)
            .deleteDisabled(true)
        }
    }

    @ViewBuilder
    private func tagGroupedBucketSection(
        _ bucket: TodoTagGroupBucket<TodoTaskItem>,
        state: TaskListViewState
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
                    listTitlesById: state.listTitlesById,
                    showListChip: state.showListChip,
                    showMyDayBadge: state.showMyDayBadge,
                    displayedSlice: bucket.items,
                    plannedHorizon: nil
                )
                .moveDisabled(true)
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
                    Label("新建", systemImage: "plus")
                        .font(.caption.weight(.medium))
                }
                .buttonStyle(.plain)
                .foregroundStyle(TodoColors.accent)
            }
            .textCase(nil)
        }
    }

    @ViewBuilder
    private func bottomBarContent(_ state: TaskListViewState) -> some View {
        ZStack {
            QuickAddBar(
                activeFilter: filter,
                lists: snapshot.lists,
                selectedTag: selectedTag,
                availableTags: state.allWorkspaceTags,
                onSubmit: onQuickAdd
            )
            .opacity(isMultiSelectMode ? 0 : 1)
            .allowsHitTesting(!isMultiSelectMode)
            .accessibilityHidden(isMultiSelectMode)

            if isMultiSelectMode {
                HStack(spacing: 4) {
                    batchBarButton(
                        title: state.batchWillComplete ? "完成" : "未完成",
                        systemImage: state.batchWillComplete ? "checkmark.circle" : "arrow.uturn.backward",
                        identifier: "ios_batch_complete",
                        disabled: selectedTaskIds.isEmpty || isBatchActionRunning
                    ) {
                        let ids = Array(selectedTaskIds)
                        let targetCompleted = state.batchWillComplete
                        isBatchActionRunning = true
                        Task {
                            let count = await container.repository.batchSetTasksCompletedAsync(
                                taskIds: ids,
                                completed: targetCompleted,
                                today: state.today
                            )
                            isBatchActionRunning = false
                            if count > 0 { TodoFeedbackEngine.shared.playLightTap() }
                            exitMultiSelect()
                        }
                    }
                    batchBarButton(
                        title: "移动",
                        systemImage: "folder",
                        identifier: "ios_batch_move",
                        disabled: selectedTaskIds.isEmpty || isBatchActionRunning
                    ) {
                        isBatchMoveSheetPresented = true
                    }
                    batchBarButton(
                        title: state.batchWillAddMyDay ? "今日" : "移出",
                        systemImage: state.batchWillAddMyDay ? "sun.max" : "sun.max.slash",
                        identifier: "ios_batch_myday",
                        disabled: selectedTaskIds.isEmpty || isBatchActionRunning
                    ) {
                        let ids = Array(selectedTaskIds)
                        let targetMyDay = state.batchWillAddMyDay
                        isBatchActionRunning = true
                        Task {
                            let count = await container.repository.batchSetTasksMyDayAsync(
                                taskIds: ids,
                                inMyDay: targetMyDay,
                                today: state.today
                            )
                            isBatchActionRunning = false
                            if count > 0 { TodoFeedbackEngine.shared.playLightTap() }
                            exitMultiSelect()
                        }
                    }
                    batchBarButton(
                        title: state.batchWillMarkImportant ? "重要" : "取消",
                        systemImage: state.batchWillMarkImportant ? "star" : "star.slash",
                        identifier: "ios_batch_important",
                        disabled: selectedTaskIds.isEmpty || isBatchActionRunning
                    ) {
                        let ids = Array(selectedTaskIds)
                        let targetImportant = state.batchWillMarkImportant
                        isBatchActionRunning = true
                        Task {
                            let count = await container.repository.batchSetTasksImportantAsync(
                                taskIds: ids,
                                important: targetImportant
                            )
                            isBatchActionRunning = false
                            if count > 0 { TodoFeedbackEngine.shared.playLightTap() }
                            exitMultiSelect()
                        }
                    }
                    batchBarButton(
                        title: "删除",
                        systemImage: "trash",
                        role: .destructive,
                        identifier: "ios_batch_delete",
                        disabled: selectedTaskIds.isEmpty || isBatchActionRunning
                    ) {
                        isBatchDeleteConfirmPresented = true
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            }
        }
    }

    private func applyLifecycleModifiers<Content: View>(to content: Content, state: TaskListViewState) -> some View {
        content
            .onAppear {
                TodoFeedbackEngine.shared.prepare()
                viewMode = TodoTagHelper.viewMode(forKey: viewModeStorageKey)
            }
            .onDisappear {
                coordinator.clearAll()
                externalCelebrationTriggers.removeAll()
            }
            .onChange(of: filter) { _, _ in
                tagFilter = .all
                activeGroupQuickAddId = nil
                groupQuickAddTitle = ""
                viewMode = TodoTagHelper.viewMode(forKey: viewModeStorageKey)
                editMode = .inactive
                exitMultiSelect()
                isAddExistingSheetPresented = false
                coordinator.clearAll()
                externalCelebrationTriggers.removeAll()
            }
            .onChange(of: snapshot.activeUid) { _, _ in
                tagFilter = .all
                activeGroupQuickAddId = nil
                groupQuickAddTitle = ""
                exitMultiSelect()
                isAddExistingSheetPresented = false
                coordinator.clearAll()
                externalCelebrationTriggers.removeAll()
            }
            .onChange(of: sortMode) { _, _ in
                coordinator.clearAll()
                externalCelebrationTriggers.removeAll()
            }
            .onChange(of: snapshot.tasks) { _, latestTasks in
                let validCompletedIds = Set(latestTasks.filter(\.value.isCompleted).map(\.id))
                let activeIds = Set(latestTasks.filter { !$0.value.isCompleted }.map(\.id))
                coordinator.prune(validCompletedTaskIds: validCompletedIds, activeTaskIds: activeIds)
            }
            .onChange(of: state.visibleSelectableTaskIds) { _, nextVisible in
                if isMultiSelectMode {
                    selectedTaskIds = selectedTaskIds.intersection(Set(nextVisible))
                }
            }
    }

    @ViewBuilder
    private func batchMoveSheet() -> some View {
        NavigationStack {
            List {
                Button("收集箱") {
                    guard !isBatchActionRunning else { return }
                    let ids = Array(selectedTaskIds)
                    isBatchActionRunning = true
                    isBatchMoveSheetPresented = false
                    Task {
                        let count = await container.repository.batchMoveTasksToListAsync(taskIds: ids, targetListId: nil)
                        isBatchActionRunning = false
                        if count > 0 { TodoFeedbackEngine.shared.playLightTap() }
                        exitMultiSelect()
                    }
                }
                ForEach(snapshot.lists) { list in
                    Button(list.value.title) {
                        guard !isBatchActionRunning else { return }
                        let ids = Array(selectedTaskIds)
                        let targetId = list.id
                        isBatchActionRunning = true
                        isBatchMoveSheetPresented = false
                        Task {
                            let count = await container.repository.batchMoveTasksToListAsync(taskIds: ids, targetListId: targetId)
                            isBatchActionRunning = false
                            if count > 0 { TodoFeedbackEngine.shared.playLightTap() }
                            exitMultiSelect()
                        }
                    }
                }
            }
            .navigationTitle("将 \(selectedTaskIds.count) 项移至…")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { isBatchMoveSheetPresented = false }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func applyPresentationModifiers<Content: View>(to content: Content, state: TaskListViewState) -> some View {
        content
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
                        let count = await container.repository.batchDeleteTasksAsync(taskIds: ids)
                        isBatchActionRunning = false
                        if count > 0 { TodoFeedbackEngine.shared.playLightTap() }
                        exitMultiSelect()
                    }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("删除后将同步到其他设备，无法恢复。")
            }
            .sheet(isPresented: $isBatchMoveSheetPresented) {
                batchMoveSheet()
            }
            .sheet(isPresented: $isAddExistingSheetPresented) {
                if let activeCustomList = state.activeCustomList {
                    AddExistingTasksSheet(
                        targetList: activeCustomList,
                        tasks: snapshot.tasks,
                        lists: snapshot.lists
                    ) { ids in
                        guard !isBatchActionRunning else { return }
                        let targetId = activeCustomList.id
                        isBatchActionRunning = true
                        Task {
                            let count = await container.repository.batchMoveTasksToListAsync(taskIds: ids, targetListId: targetId)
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
                        onBatchOverdueDueDate?(ids, nil)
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

    @ToolbarContentBuilder
    private func listToolbar(_ state: TaskListViewState) -> some ToolbarContent {
        if showSidebarTrigger {
            ToolbarItem(placement: .topBarLeading) {
                Button {
                    onOpenOverview()
                } label: {
                    Label("全部清单", systemImage: "sidebar.left")
                }
            }
        }

        ToolbarItemGroup(placement: .topBarTrailing) {
            if isMultiSelectMode {
                Button(state.allVisibleSelected ? "取消全选" : "全选") {
                    if state.allVisibleSelected {
                        selectedTaskIds.removeAll()
                    } else {
                        selectedTaskIds = Set(state.visibleSelectableTaskIds)
                    }
                }
                .disabled(state.visibleSelectableTaskIds.isEmpty)
                .accessibilityIdentifier("ios_multiselect_select_all")

                Button("完成") {
                    exitMultiSelect()
                }
                .fontWeight(.semibold)
                .accessibilityIdentifier("ios_multiselect_done")
            } else if editMode == .active {
                Button("完成") {
                    withAnimation(.snappy) {
                        editMode = .inactive
                    }
                }
                .fontWeight(.semibold)
            } else {
                if filter == .today {
                    Button {
                        onOpenSuggestions()
                    } label: {
                        Image(systemName: "sparkles")
                    }
                    .accessibilityLabel("今日建议")
                }

                Menu {
                    if filter == .today {
                        Menu("我的一天展示规则", systemImage: "line.3.horizontal.decrease.circle") {
                            Picker("我的一天展示规则", selection: Binding(
                                get: { myDayStrategy },
                                set: { next in
                                    myDayStrategyRaw = next.rawValue
                                    reloadWidgetsIfNeeded()
                                }
                            )) {
                                ForEach(MyDayDisplayStrategy.allCases) { strategy in
                                    Text(strategy.displayTitle).tag(strategy)
                                }
                            }
                        }
                        Divider()
                    }

                    Menu("排序方式", systemImage: "arrow.up.arrow.down") {
                        Picker("排序方式", selection: $sortMode) {
                            ForEach(TodoSortMode.allCases, id: \.self) { mode in
                                Text(mode.label).tag(mode)
                            }
                        }
                    }

                    if filter != .planned {
                        Button(
                            viewMode == .byTag ? "切换为平铺视图" : "按标签分组展示",
                            systemImage: viewMode == .byTag ? "list.bullet" : "rectangle.3.group"
                        ) {
                            let next: TodoTaskViewMode = viewMode == .byTag ? .flat : .byTag
                            viewMode = next
                            TodoTagHelper.setViewMode(next, forKey: viewModeStorageKey)
                        }
                    }

                    if !state.visibleSelectableTaskIds.isEmpty {
                        Button("多选待办", systemImage: "checklist") {
                            isMultiSelectMode = true
                            selectedTaskIds.removeAll()
                        }
                        .accessibilityIdentifier("ios_multiselect_button")
                    }

                    if filter != .planned && state.activeTasks.count > 1 && tagFilter == .all && viewMode == .flat {
                        Button("调整顺序", systemImage: "arrow.up.arrow.down.square") {
                            withAnimation(.snappy) {
                                sortMode = .manual
                                editMode = .active
                            }
                        }
                    }

                    if case let .customList(listId) = filter {
                        Divider()
                        Button("添加已有待办", systemImage: "text.badge.plus") {
                            isAddExistingSheetPresented = true
                        }
                        .accessibilityIdentifier("ios_add_existing_button")
                        if let onCopyCustomListToShared {
                            let copyLabel: String = switch authSnapshot.status {
                            case .authenticated: "复制为共享清单"
                            case .reauthRequired: "重新授权后可复制"
                            case .guest: "登录后可复制为共享清单"
                            }
                            Button(copyLabel, systemImage: "person.2") {
                                onCopyCustomListToShared(listId)
                            }
                        }
                        if let onRenameCustomList {
                            Button("重命名清单", systemImage: "pencil") {
                                onRenameCustomList(listId)
                            }
                        }
                        if let onDeleteCustomList {
                            Button("删除清单", systemImage: "trash", role: .destructive) {
                                onDeleteCustomList(listId)
                            }
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .accessibilityLabel("排序与更多操作")

                Button {
                    onOpenAccountSheet()
                } label: {
                    accountStatusIcon
                }
                .accessibilityLabel(accountAccessibilityLabel)
                .accessibilityValue(accountAccessibilityValue)
                .accessibilityIdentifier("ios_task_list_account_button")
            }
        }
    }

    @ViewBuilder
    private func plannedBucketSection(
        _ bucket: PlannedDisplayBucket,
        listTitlesById: [String: String],
        showListChip: Bool,
        showMyDayBadge: Bool,
        today: Date
    ) -> some View {
        Section {
            ForEach(bucket.tasks) { task in
                taskRow(
                    task,
                    listTitlesById: listTitlesById,
                    showListChip: showListChip,
                    showMyDayBadge: showMyDayBadge,
                    displayedSlice: bucket.tasks,
                    plannedHorizon: bucket.horizon
                )
                .moveDisabled(true)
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
                    Menu {
                        Button("全部顺延到今天", systemImage: "calendar") {
                            onBatchOverdueDueDate?(bucket.overdueTargets.map(\.id), TodoDateUtils.todayKey(today: today))
                        }
                        Button("全部清除截止日期", systemImage: "calendar.badge.minus") {
                            requestClearOverdueDueDates(bucket.overdueTargets)
                        }
                    } label: {
                        Label("批量处理", systemImage: "ellipsis.circle")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(TodoColors.overdueRed)
                    }
                    .accessibilityIdentifier("ios_overdue_batch_menu")
                }
            }
            .textCase(nil)
        }
    }

    @ViewBuilder
    private func taskRow(
        _ task: TodoTaskItem,
        listTitlesById: [String: String],
        showListChip: Bool,
        showMyDayBadge: Bool,
        displayedSlice: [TodoTaskItem],
        plannedHorizon: PlannedHorizon?
    ) -> some View {
        let listTitle = task.value.listId.flatMap { listTitlesById[$0] }
        let inMyDay = task.value.isInMyDay()
        let isLingering = coordinator.lingerStore.contains(task.id)
        let isSelected = selectedTaskIds.contains(task.id)
        TaskRowView(
            task: task,
            listTitle: listTitle,
            showListChip: showListChip,
            showMyDayBadge: showMyDayBadge,
            isLingeringCompleted: isLingering,
            deferredError: snapshot.deferredTaskErrors[task.id],
            celebrationTrigger: externalCelebrationTriggers[task.id, default: 0],
            isMultiSelectMode: isMultiSelectMode,
            isMultiSelected: isSelected,
            onToggleMultiSelect: {
                if isSelected {
                    selectedTaskIds.remove(task.id)
                } else {
                    selectedTaskIds.insert(task.id)
                }
            },
            onToggleComplete: {
                handleToggleComplete(task, inDisplayedSlice: displayedSlice, plannedHorizon: plannedHorizon)
            },
            onToggleImportant: { onToggleImportant(task) },
            onTap: { onSelectTask(task) },
            onSelectTag: { tag in
                let same = selectedTag != nil
                    && TodoTagHelper.tagKey(selectedTag!) == TodoTagHelper.tagKey(tag)
                tagFilter = same ? .all : .tag(tag)
                if tagFilter != .all && editMode == .active {
                    editMode = .inactive
                }
            }
        )
        .swipeActions(edge: .leading, allowsFullSwipe: !isMultiSelectMode) {
            if !isMultiSelectMode {
                Button {
                    triggerCompleteFromExternalAction(task, inDisplayedSlice: displayedSlice, plannedHorizon: plannedHorizon)
                } label: {
                    Label(
                        (task.value.isCompleted || isLingering) ? "标为未完成" : "完成",
                        systemImage: (task.value.isCompleted || isLingering) ? "arrow.uturn.backward" : "checkmark"
                    )
                }
                .tint(TodoColors.accent)
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if !isMultiSelectMode {
                Button(role: .destructive) {
                    coordinator.discardLinger(taskId: task.id)
                    onDeleteTask(task)
                } label: {
                    Label("删除", systemImage: "trash")
                }
                Button {
                    TodoFeedbackEngine.shared.playLightTap()
                    onToggleMyDay(task)
                } label: {
                    Label(inMyDay ? "移出今天" : "我的一天", systemImage: inMyDay ? "sun.max.slash" : "sun.max")
                }
                .tint(TodoColors.importantAmber)
            }
        }
        .contextMenu {
            Button(
                (task.value.isCompleted || isLingering) ? "标为未完成" : "完成",
                systemImage: (task.value.isCompleted || isLingering) ? "arrow.uturn.backward" : "checkmark.circle"
            ) {
                triggerCompleteFromExternalAction(task, inDisplayedSlice: displayedSlice, plannedHorizon: plannedHorizon)
            }
            Button(
                task.value.isImportant ? "取消重要" : "标为重要",
                systemImage: task.value.isImportant ? "star.slash" : "star"
            ) {
                onToggleImportant(task)
            }
            Button(
                inMyDay ? "移出今天" : "加入我的一天",
                systemImage: inMyDay ? "sun.max.slash" : "sun.max"
            ) {
                onToggleMyDay(task)
            }
            Divider()
            Button("设为今天到期", systemImage: "calendar") {
                onUpdateTaskDueDate?(task, TodoDateUtils.todayKey())
            }
            Button("设为明天到期", systemImage: "calendar.badge.plus") {
                onUpdateTaskDueDate?(task, TodoDateUtils.tomorrowKey())
            }
            if task.value.dueDateKey != nil {
                Button("清除截止日期", systemImage: "calendar.badge.minus") {
                    onUpdateTaskDueDate?(task, nil)
                }
            }
            Menu("移动到清单", systemImage: "folder") {
                Button {
                    onMoveTaskToList?(task, nil)
                } label: {
                    HStack {
                        Text("收集箱")
                        if task.value.listId == nil {
                            Image(systemName: "checkmark")
                        }
                    }
                }
                if !snapshot.lists.isEmpty {
                    Divider()
                }
                ForEach(snapshot.lists) { list in
                    Button {
                        onMoveTaskToList?(task, list.id)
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
            Button("多选", systemImage: "checklist") {
                isMultiSelectMode = true
                selectedTaskIds = [task.id]
            }
            Button("删除", systemImage: "trash", role: .destructive) {
                coordinator.discardLinger(taskId: task.id)
                onDeleteTask(task)
            }
        }
    }

    private func exitMultiSelect() {
        isMultiSelectMode = false
        selectedTaskIds.removeAll()
        isBatchMoveSheetPresented = false
        isBatchDeleteConfirmPresented = false
    }

    @ViewBuilder
    private func batchBarButton(
        title: String,
        systemImage: String,
        role: ButtonRole? = nil,
        identifier: String,
        disabled: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(role: role, action: action) {
            VStack(spacing: 3) {
                Image(systemName: systemImage)
                    .font(.system(size: 17))
                Text(title)
                    .font(.caption2)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 4)
        }
        .disabled(disabled)
        .accessibilityIdentifier(identifier)
        .foregroundStyle(disabled ? Color.secondary.opacity(0.45) : (role == .destructive ? TodoColors.overdueRed : Color.primary))
    }

    private func requestClearOverdueDueDates(_ targets: [TodoTaskItem]) {
        guard !targets.isEmpty else { return }
        if targets.count == 1 {
            onBatchOverdueDueDate?([targets[0].id], nil)
            return
        }
        pendingClearOverdueTaskIds = targets.map(\.id)
    }

    private func reloadWidgetsIfNeeded() {
        #if canImport(WidgetKit)
        if !TodoConfig.isRunningUnderXCTest {
            WidgetCenter.shared.reloadAllTimelines()
        }
        #endif
    }

    private func submitGroupQuickAdd(_ bucket: TodoTagGroupBucket<TodoTaskItem>) {
        let parsed = TodoTagHelper.parseQuickAddTags(
            groupQuickAddTitle,
            presetTags: bucket.tag.map { [$0] } ?? []
        )
        guard !parsed.title.isEmpty else { return }
        let todayKey = TodoDateUtils.todayKey()
        let listId: String? = {
            if case let .customList(id) = filter { return id }
            return nil
        }()
        let ok = onQuickAdd(
            parsed.title,
            listId,
            filter == .important,
            (filter == .today || filter == .planned) ? todayKey : nil,
            filter == .today ? todayKey : nil,
            parsed.tags
        )
        if ok {
            TodoFeedbackEngine.shared.playMediumTap()
            groupQuickAddTitle = ""
        }
    }

    private func triggerCompleteFromExternalAction(
        _ task: TodoTaskItem,
        inDisplayedSlice slice: [TodoTaskItem],
        plannedHorizon: PlannedHorizon?
    ) {
        if !task.value.isCompleted && !coordinator.lingerStore.contains(task.id) {
            externalCelebrationTriggers[task.id, default: 0] += 1
        }
        handleToggleComplete(task, inDisplayedSlice: slice, plannedHorizon: plannedHorizon)
    }

    private func handleToggleComplete(
        _ task: TodoTaskItem,
        inDisplayedSlice slice: [TodoTaskItem],
        plannedHorizon: PlannedHorizon?
    ) {
        coordinator.toggleComplete(
            task,
            inDisplayedSlice: slice,
            plannedHorizon: plannedHorizon,
            skipLinger: reduceMotion || voiceOverEnabled,
            onToggleComplete: onToggleComplete,
            onUndoStatus: onUndoStatus
        )
    }

    private var accountAccessibilityLabel: String {
        if let name = authSnapshot.displayName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return "\(name)，账号与云同步"
        }
        return "账号与云同步"
    }

    private var accountAccessibilityValue: String {
        if authSnapshot.status == .reauthRequired {
            return "需要重新授权"
        }
        if syncState.isSyncing {
            return "正在同步"
        }
        if snapshot.pendingMutationCount > 0 {
            return "待同步 \(snapshot.pendingMutationCount) 项"
        }
        return ""
    }

    private var accountStatusBadgeColor: Color? {
        if authSnapshot.status == .reauthRequired {
            return TodoColors.overdueRed
        }
        if syncState.isSyncing {
            return TodoColors.accent
        }
        if snapshot.pendingMutationCount > 0 || authSnapshot.needsProfileScopeUpgrade {
            return TodoColors.importantAmber
        }
        return nil
    }

    @ViewBuilder
    private var accountStatusIcon: some View {
        let hasProfileData = !(authSnapshot.displayName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            || !(authSnapshot.avatarUrl?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        if authSnapshot.status == .reauthRequired {
            Image(systemName: "exclamationmark.icloud")
                .foregroundStyle(TodoColors.overdueRed)
        } else if authSnapshot.status == .authenticated {
            if hasProfileData {
                AccountAvatarView(
                    authSnapshot: authSnapshot,
                    tint: TodoColors.accent,
                    fallbackIcon: snapshot.pendingMutationCount > 0 ? "arrow.triangle.2.circlepath.icloud" : "checkmark.icloud",
                    size: 26
                )
                .overlay(alignment: .bottomTrailing) {
                    if let badgeColor = accountStatusBadgeColor {
                        Circle()
                            .fill(badgeColor)
                            .frame(width: 8, height: 8)
                            .overlay(
                                Circle()
                                    .stroke(Color(uiColor: .systemBackground), lineWidth: 1.5)
                            )
                            .offset(x: 1, y: 1)
                    }
                }
            } else {
                Image(systemName: (syncState.isSyncing || snapshot.pendingMutationCount > 0) ? "arrow.triangle.2.circlepath.icloud" : "checkmark.icloud")
                    .foregroundStyle(TodoColors.accent)
                    .overlay(alignment: .bottomTrailing) {
                        if let badgeColor = accountStatusBadgeColor {
                            Circle()
                                .fill(badgeColor)
                                .frame(width: 7, height: 7)
                                .overlay(
                                    Circle()
                                        .stroke(Color(uiColor: .systemBackground), lineWidth: 1.5)
                                )
                                .offset(x: 1, y: 1)
                        }
                    }
            }
        } else {
            Image(systemName: "icloud.slash")
                .foregroundStyle(.secondary)
        }
    }

    private var navigationTitle: String {
        switch filter {
        case .today: return "我的一天"
        case .important: return "重要"
        case .planned: return "已计划"
        case .inbox: return "收集箱"
        case .all: return "全部"
        case .customList(let id):
            return snapshot.listTitle(byId: id) ?? "清单"
        }
    }

    private var headerSubtitle: String {
        switch filter {
        case .today: return TodoDateUtils.formatHeaderDate()
        case .important: return "高优先级事项"
        case .planned: return "按日期自动编排"
        case .inbox: return "未归类待办"
        case .all: return "所有清单汇总"
        case .customList: return "自定义清单"
        }
    }

    private var themeSymbol: String {
        switch filter {
        case .today: return "sun.max.fill"
        case .important: return "star.fill"
        case .planned: return "calendar"
        case .inbox: return "tray.fill"
        case .all: return "checklist"
        case .customList: return "list.bullet"
        }
    }

    private var themeTint: Color {
        switch filter {
        case .today: return TodoColors.accent
        case .important: return TodoColors.importantAmber
        case .planned: return TodoColors.plannedPurple
        case .inbox: return TodoColors.inboxTeal
        case .all: return TodoColors.todayGreen
        case .customList: return TodoColors.accent
        }
    }

    private var emptyTitle: String {
        switch filter {
        case .today: return "今天清空了"
        case .important: return "暂无重要待办"
        case .planned: return "暂无已计划待办"
        case .inbox: return "收集箱为空"
        case .all: return "还没有待办"
        case .customList: return "清单内暂无待办"
        }
    }

    private var emptyDescription: String {
        switch filter {
        case .today: return "点击右上角 ✨ 从「今日建议」挑选要推进的事，或在下方快速记一条。"
        case .important: return "点击任意待办右侧的星标，即可收集到这里。"
        case .planned: return "为待办设置截止日期后，会按已逾期、今天、明天与更晚自动分组。"
        default: return "在下方输入框输入标题并发送，即可立即离线保存。"
        }
    }

    private var emptySymbol: String {
        switch filter {
        case .today: return "sun.max"
        case .important: return "star"
        case .planned: return "calendar"
        case .inbox: return "tray"
        case .all: return "checklist"
        case .customList: return "list.bullet"
        }
    }
}

private struct ViewThemeHeaderCard: View {
    let title: String
    let subtitle: String
    let systemImage: String
    let tint: Color

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: systemImage)
                .font(.title3.weight(.semibold))
                .foregroundStyle(.white)
                .frame(width: 40, height: 40)
                .background(tint.gradient, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
        }
    }
}

private struct SyncBannerView: View {
    let authSnapshot: AuthSnapshot
    let syncState: SyncUiState
    let onOpenAccount: () -> Void
    let onRetry: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if authSnapshot.status == .reauthRequired {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(TodoColors.overdueRed)
                    Text(authSnapshot.errorMessage ?? "登录状态已过期，请重新授权云同步。")
                        .font(.caption)
                    Spacer()
                    Button("去处理", action: onOpenAccount)
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .font(.caption.weight(.semibold))
                }
            } else if let error = syncState.lastError {
                HStack(spacing: 8) {
                    Image(systemName: "wifi.exclamationmark")
                        .foregroundStyle(TodoColors.importantAmber)
                    Text(error)
                        .font(.caption)
                    Spacer()
                    Button("重试", action: onRetry)
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .font(.caption.weight(.semibold))
                        .disabled(syncState.isSyncing)
                    Button("关闭", action: onDismiss)
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .font(.caption)
                }
            }
            ForEach(syncState.notices) { notice in
                HStack(alignment: .center, spacing: 8) {
                    Image(systemName: notice.kind == .conflict ? "arrow.triangle.merge" : "exclamationmark.circle")
                        .foregroundStyle(notice.kind == .conflict ? TodoColors.importantAmber : TodoColors.overdueRed)
                    Text(notice.message)
                        .font(.caption)
                    Spacer()
                    Button("知道了", action: onDismiss)
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .font(.caption)
                }
            }
        }
    }
}
