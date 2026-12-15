import SwiftUI

struct MacTodoTaskListView: View {
    let filter: TodoFilter
    @Bindable var container: TodoAppContainer
    @Binding var selection: MacTodoSelection?
    @Binding var sortMode: TodoSortMode
    @Binding var searchText: String
    @Binding var isInspectorPresented: Bool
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
    @State private var coordinator = TaskCompletionCoordinator()
    @State private var externalCelebrationTriggers: [String: Int] = [:]
    @FocusState private var isTaskListFocused: Bool
    @FocusState private var isQuickAddFocused: Bool
    @FocusState private var focusedGroupQuickAdd: Bool

    @Environment(\.openSettings) private var openSettings

    private var selectedTag: String? { tagFilter.selectedTagString }

    private var viewModeStorageKey: String {
        "personal:\(filter.storageKey)"
    }

    var body: some View {
        let repo = container.repository
        let snapshot = repo.snapshot
        let syncState = repo.syncState
        let authSnapshot = container.authSnapshot
        let today = Date()
        let listTitlesById = Dictionary(snapshot.lists.map { ($0.id, $0.value.title) }, uniquingKeysWith: { _, latest in latest })

        let filteredByRoute = filter.filterTasks(snapshot.tasks, today: today)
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
        let plannedBuckets: [(horizon: PlannedHorizon, tasks: [TodoTaskItem])] = filter == .planned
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
                return displayedBucket.isEmpty ? nil : (horizon, displayedBucket)
            }
            : []

        let hasVisibleActive = filter == .planned ? !plannedBuckets.isEmpty : !displayedActive.isEmpty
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

        VStack(spacing: 0) {
            let showsTagBar = !currentViewTags.isEmpty || tagFilter != .all
            if showsTagBar {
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

            List(selection: $selection) {
            if syncState.lastError != nil || !syncState.notices.isEmpty || authSnapshot.status == .reauthRequired || !snapshot.deferredTaskErrors.isEmpty {
                Section {
                    bannersSection(
                        authSnapshot: authSnapshot,
                        syncState: syncState,
                        deferredCount: snapshot.deferredTaskErrors.count
                    )
                    .listRowSeparator(.hidden)
                }
            }

            if !hasVisibleActive && displayedCompleted.isEmpty {
                Section {
                    ContentUnavailableView {
                        let emptyHeader: (String, String) = {
                            switch tagFilter {
                            case .uncategorized:
                                return ("「未分类」下暂无待办", "tag")
                            case .tag(let tag):
                                return ("标签「#\(tag)」下暂无待办", "tag")
                            case .all:
                                return (emptyTitle, filter.symbolName)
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
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 36)
                    .listRowSeparator(.hidden)
                }
            } else if filter == .planned {
                ForEach(plannedBuckets, id: \.horizon) { bucket in
                    Section {
                        ForEach(bucket.tasks) { task in
                            taskRow(
                                task,
                                listTitlesById: listTitlesById,
                                showListChip: showListChip,
                                showMyDayBadge: true,
                                displayedSlice: bucket.tasks,
                                plannedHorizon: bucket.horizon,
                                deferredReason: snapshot.deferredTaskErrors[task.id]
                            )
                        }
                    } header: {
                        HStack {
                            Text(bucket.horizon.label)
                                .foregroundStyle(bucket.horizon == .overdue ? TodoColors.overdueRed : .secondary)
                            Spacer()
                            Text("\(bucket.tasks.count)")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            } else if isTagGrouped && !groupedTagBuckets.isEmpty {
                ForEach(groupedTagBuckets) { bucket in
                    Section {
                        if activeGroupQuickAddId == bucket.id {
                            HStack(spacing: 8) {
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
                                deferredReason: snapshot.deferredTaskErrors[task.id]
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
            } else {
                Section {
                    ForEach(displayedActive) { task in
                        taskRow(
                            task,
                            listTitlesById: listTitlesById,
                            showListChip: showListChip,
                            showMyDayBadge: filter != .today,
                            displayedSlice: displayedActive,
                            plannedHorizon: nil,
                            deferredReason: snapshot.deferredTaskErrors[task.id]
                        )
                    }
                }
            }

            if !displayedCompleted.isEmpty {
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
                                deferredReason: snapshot.deferredTaskErrors[task.id]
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
        }
        .macTaskListStyle(showsTagBar: showsTagBar)
        .focused($isTaskListFocused)
        .searchable(text: $searchText, placement: .toolbar, prompt: "搜索标题、备注、标签、子步骤或清单")
        .macBottomSafeAreaBar {
            quickAddBar
                .padding(.horizontal, 14)
                .padding(.bottom, 10)
        }
        .navigationTitle(filter.displayTitle(lists: snapshot.lists))
        .navigationSubtitle("\(activeTasks.count) 项未完成")
        .toolbar {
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
                            tasks: snapshot.tasks,
                            lists: snapshot.lists
                        ) { task in
                            _ = repo.toggleTaskMyDay(taskId: task.id)
                        }
                    }
                }

                if let currentCustomList {
                    Menu {
                        Button("重命名清单") { onRenameList(currentCustomList) }
                        if authSnapshot.status == .authenticated {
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

                if authSnapshot.status == .authenticated {
                    Button {
                        Task { await container.syncNow() }
                    } label: {
                        if syncState.isSyncing {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Label("同步", systemImage: "arrow.triangle.2.circlepath")
                        }
                    }
                    .disabled(syncState.isSyncing)
                    .help("立即同步 (⌘R)")
                }

                Button {
                    isInspectorPresented.toggle()
                } label: {
                    Label("详情栏", systemImage: "sidebar.right")
                }
                .help("显示或隐藏右侧详情栏 (⌥⌘I)")
            }
        }
        .onChange(of: quickAddFocusTrigger) { _, _ in
            isQuickAddFocused = true
        }
        .onChange(of: completedTasks.map(\.id)) { _, completedIds in
            coordinator.prune(
                validCompletedTaskIds: Set(completedIds),
                activeTaskIds: Set(activeTasks.map(\.id))
            )
        }
            .onAppear {
                viewMode = TodoTagHelper.viewMode(forKey: viewModeStorageKey)
            }
            .onChange(of: filter) { _, _ in
                tagFilter = .all
                activeGroupQuickAddId = nil
                groupQuickAddTitle = ""
                viewMode = TodoTagHelper.viewMode(forKey: viewModeStorageKey)
            }
            .onChange(of: snapshot.activeUid) { _, _ in
                tagFilter = .all
                activeGroupQuickAddId = nil
                groupQuickAddTitle = ""
                coordinator.clearAll()
                externalCelebrationTriggers.removeAll()
            }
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
                    .foregroundStyle(MacTodoFilterHelper.tint(for: filter))

                TextField("添加待办到「\(filter.displayTitle(lists: container.repository.snapshot.lists))」（支持 #标签）…", text: $quickAddTitle)
                    .textFieldStyle(.plain)
                    .focused($isQuickAddFocused)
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
            .padding(.vertical, 9)
            .macGlassSurface(cornerRadius: 12)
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

        HStack(spacing: 10) {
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

            Button {
                TodoFeedbackEngine.shared.playLightTap()
                _ = container.repository.toggleTaskImportant(taskId: task.id)
            } label: {
                MacTaskStarLabel(isImportant: task.value.isImportant)
            }
            .buttonStyle(.plain)
            .help(task.value.isImportant ? "取消重要" : "标为重要")
        }
        .padding(.vertical, 5)
        .modifier(MacTaskRowHighlight(
            selected: selection == .personalTask(task.id),
            focused: isTaskListFocused
        ))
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
            Divider()
            Button("删除待办", role: .destructive) {
                deleteTask(task)
            }
        }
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
        syncState: SyncUiState,
        deferredCount: Int
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if authSnapshot.status == .reauthRequired {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(TodoColors.overdueRed)
                    Text(authSnapshot.errorMessage ?? "登录状态已过期，请重新授权以恢复云端同步。")
                        .font(.caption)
                    Spacer()
                    Button("打开账号设置") { openSettings() }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                }
            }

            if deferredCount > 0 {
                HStack(spacing: 8) {
                    Image(systemName: "tray.full.fill")
                        .foregroundStyle(TodoColors.importantAmber)
                    Text("有 \(deferredCount) 项任务已达当前云端同步条数上限，暂保留在本机，删除旧任务后会自动继续同步。")
                        .font(.caption)
                    Spacer()
                }
            }

            if let error = syncState.lastError, !error.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "wifi.exclamationmark")
                        .foregroundStyle(TodoColors.importantAmber)
                    Text(error)
                        .font(.caption)
                    Spacer()
                    Button("重试") { Task { await container.syncNow() } }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    Button("关闭") { container.repository.clearSyncNotices() }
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

    private var emptyTitle: String {
        if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "未找到匹配的待办"
        }
        switch filter {
        case .today: return "今日暂无待办"
        case .important: return "暂无重要待办"
        case .planned: return "暂无计划内待办"
        case .inbox: return "收集箱为空"
        case .all: return "还没有任何待办"
        case .customList: return "此清单暂无待办"
        }
    }

    private var emptyDescription: String {
        if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "试试更换搜索关键词。"
        }
        return "在下方输入框添加新待办，按 Enter 立即保存。"
    }
}

private struct MacMyDaySuggestionsPopover: View {
    let tasks: [TodoTaskItem]
    let lists: [TodoListItem]
    let onAddToMyDay: (TodoTaskItem) -> Void

    var body: some View {
        let today = Date()
        let listTitles = Dictionary(lists.map { ($0.id, $0.value.title) }, uniquingKeysWith: { _, latest in latest })
        let candidates = MyDaySuggestionsBuilder.build(tasks: tasks, today: today).flattened

        VStack(alignment: .leading, spacing: 10) {
            Text("今日建议")
                .font(.headline)
            if candidates.isEmpty {
                Text("其余未完成待办都已经在「我的一天」或今日到期清单中。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 12)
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
                                }
                                .buttonStyle(.borderless)
                            }
                            Divider()
                        }
                    }
                }
                .frame(maxHeight: 280)
            }
        }
        .padding(14)
        .frame(width: 320)
    }
}
