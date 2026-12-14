import SwiftUI

struct UndoBannerPayload: Equatable, Identifiable {
    let id = UUID()
    let originatingUid: String
    let message: String
    let restoreAction: UndoKind

    enum UndoKind: Equatable {
        case status(taskId: String, previousStatus: TodoStatus, spawnedChildId: String?)
        case deletedTask(TodoTaskItem)
    }
}

struct TaskListView: View {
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
    let onQuickAdd: (_ title: String, _ listId: String?, _ important: Bool, _ dueDateKey: String?, _ myDayDate: String?) -> Bool
    let onRenameCustomList: ((_ listId: String) -> Void)?
    let onDeleteCustomList: ((_ listId: String) -> Void)?
    var onCopyCustomListToShared: ((_ listId: String) -> Void)? = nil
    var onMoveTasks: ((_ orderedTasks: [TodoTaskItem], _ fromOffsets: IndexSet, _ toOffset: Int) -> Void)? = nil

    @State private var showCompleted: Bool = false
    @State private var editMode: EditMode = .inactive
    @State private var coordinator = TaskCompletionCoordinator()
    @State private var externalCelebrationTriggers: [String: Int] = [:]
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOverEnabled

    var body: some View {
        let today = Date()
        let todayKey = TodoDateUtils.todayKey(today: today)
        let filtered = filterTasks(snapshot.tasks, filter: filter, todayKey: todayKey, today: today)
        let activeTasks = sortTasks(filtered.filter { !$0.value.isCompleted }, mode: sortMode)
        let completedTasks = filtered.filter(\.value.isCompleted)
        let allTasksById = Dictionary(snapshot.tasks.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let displayedActiveTasks = coordinator.lingerStore.displayedActiveTasks(
            baseActive: activeTasks,
            allTasksById: allTasksById,
            plannedHorizon: nil,
            matchAnyHorizon: true
        )
        let displayedCompletedTasks = coordinator.lingerStore.displayedCompletedTasks(baseCompleted: completedTasks)
        let plannedDisplayedBuckets: [(horizon: PlannedHorizon, tasks: [TodoTaskItem])] = filter == .planned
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
        let hasVisibleActiveTasks = filter == .planned ? !plannedDisplayedBuckets.isEmpty : !displayedActiveTasks.isEmpty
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

        List {
            Section {
                ViewThemeHeaderCard(
                    title: headerSubtitle,
                    subtitle: cardSubtitle,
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

            if !hasVisibleActiveTasks && displayedCompletedTasks.isEmpty {
                Section {
                    ContentUnavailableView {
                        Label(emptyTitle, systemImage: emptySymbol)
                    } description: {
                        Text(emptyDescription)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 32)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    .moveDisabled(true)
                    .deleteDisabled(true)
                }
            } else if filter == .planned {
                ForEach(plannedDisplayedBuckets, id: \.horizon) { bucket in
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
                        HStack {
                            Text(bucket.horizon.label)
                                .foregroundStyle(bucket.horizon == .overdue ? TodoColors.overdueRed : .secondary)
                            Spacer()
                            Text("\(bucket.tasks.count)")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        .textCase(nil)
                    }
                }
            } else if !displayedActiveTasks.isEmpty {
                Section {
                    ForEach(displayedActiveTasks) { task in
                        taskRow(
                            task,
                            listTitlesById: listTitlesById,
                            showListChip: showListChip,
                            showMyDayBadge: showMyDayBadge,
                            displayedSlice: displayedActiveTasks,
                            plannedHorizon: nil
                        )
                        .moveDisabled(sortMode != .manual || !coordinator.lingerStore.isEmpty)
                    }
                    .onMove { offsets, destination in
                        sortMode = .manual
                        onMoveTasks?(activeTasks, offsets, destination)
                    }
                }
            }

            if !completedTasks.isEmpty {
                Section {
                    if showCompleted {
                        ForEach(displayedCompletedTasks) { task in
                            taskRow(
                                task,
                                listTitlesById: listTitlesById,
                                showListChip: showListChip,
                                showMyDayBadge: showMyDayBadge,
                                displayedSlice: displayedCompletedTasks,
                                plannedHorizon: nil
                            )
                            .modifier(CompletedLandedRowBackgroundModifier(coordinator: coordinator, taskId: task.id))
                            .moveDisabled(true)
                        }
                    }
                } header: {
                    CompletedSectionHeaderView(
                        coordinator: coordinator,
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
        .listStyle(.insetGrouped)
        .listSectionSpacing(.compact)
        .scrollDismissesKeyboard(.interactively)
        .environment(\.editMode, $editMode)
        .refreshable {
            await onSyncNow()
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            QuickAddBar(activeFilter: filter, lists: snapshot.lists, onSubmit: onQuickAdd)
        }
        .navigationTitle(navigationTitle)
        .navigationBarTitleDisplayMode(.large)
        .onAppear {
            TodoFeedbackEngine.shared.prepare()
        }
        .onDisappear {
            coordinator.clearAll()
            externalCelebrationTriggers.removeAll()
        }
        .onChange(of: filter) { _, _ in
            editMode = .inactive
            coordinator.clearAll()
            externalCelebrationTriggers.removeAll()
        }
        .onChange(of: snapshot.activeUid) { _, _ in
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
        .toolbar {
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
                if editMode == .active {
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
                        Menu("排序方式", systemImage: "arrow.up.arrow.down") {
                            Picker("排序方式", selection: $sortMode) {
                                ForEach(TodoSortMode.allCases, id: \.self) { mode in
                                    Text(mode.label).tag(mode)
                                }
                            }
                        }

                        if filter != .planned && activeTasks.count > 1 {
                            Button("调整顺序", systemImage: "arrow.up.arrow.down.square") {
                                withAnimation(.snappy) {
                                    sortMode = .manual
                                    editMode = .active
                                }
                            }
                        }

                        if case let .customList(listId) = filter {
                            Divider()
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
                }
            }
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
        TaskRowView(
            task: task,
            listTitle: listTitle,
            showListChip: showListChip,
            showMyDayBadge: showMyDayBadge,
            isLingeringCompleted: isLingering,
            deferredError: snapshot.deferredTaskErrors[task.id],
            celebrationTrigger: externalCelebrationTriggers[task.id, default: 0],
            onToggleComplete: {
                handleToggleComplete(task, inDisplayedSlice: displayedSlice, plannedHorizon: plannedHorizon)
            },
            onToggleImportant: { onToggleImportant(task) },
            onTap: { onSelectTask(task) }
        )
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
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
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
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
            Button("删除", systemImage: "trash", role: .destructive) {
                coordinator.discardLinger(taskId: task.id)
                onDeleteTask(task)
            }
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

    @ViewBuilder
    private var accountStatusIcon: some View {
        let hasProfileData = !(authSnapshot.displayName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            || !(authSnapshot.avatarUrl?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        if syncState.isSyncing {
            ProgressView()
                .controlSize(.small)
        } else if authSnapshot.status == .reauthRequired {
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
                .overlay(alignment: .topTrailing) {
                    if snapshot.pendingMutationCount > 0 {
                        Circle()
                            .fill(TodoColors.importantAmber)
                            .frame(width: 8, height: 8)
                            .offset(x: 2, y: -2)
                    }
                }
            } else {
                Image(systemName: snapshot.pendingMutationCount > 0 ? "arrow.triangle.2.circlepath.icloud" : "checkmark.icloud")
                    .foregroundStyle(TodoColors.accent)
                    .overlay(alignment: .topTrailing) {
                        if authSnapshot.needsProfileScopeUpgrade {
                            Circle()
                                .fill(TodoColors.importantAmber)
                                .frame(width: 7, height: 7)
                                .offset(x: 2, y: -2)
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

    private func filterTasks(
        _ tasks: [TodoTaskItem],
        filter: TodoFilter,
        todayKey _: String,
        today: Date
    ) -> [TodoTaskItem] {
        switch filter {
        case .today:
            return tasks.filter { $0.value.isTodayOrMyDay(today: today) }
        case .important:
            return tasks.filter { $0.value.isImportant }
        case .planned:
            return tasks.filter { $0.value.dueDateKey != nil }
        case .inbox:
            return tasks.filter { $0.value.listId == nil }
        case .all:
            return tasks
        case .customList(let id):
            let normalized = id.lowercased()
            return tasks.filter { $0.value.listId == normalized }
        }
    }

    private func sortTasks(_ tasks: [TodoTaskItem], mode: TodoSortMode) -> [TodoTaskItem] {
        switch mode {
        case .default:
            return tasks.sorted { lhs, rhs in
                if lhs.value.isImportant != rhs.value.isImportant {
                    return lhs.value.isImportant
                }
                let lDate = lhs.value.dueDateKey ?? "9999-99-99"
                let rDate = rhs.value.dueDateKey ?? "9999-99-99"
                if lDate != rDate { return lDate < rDate }
                return lhs.updatedAt > rhs.updatedAt
            }
        case .manual:
            return tasks.sorted { lhs, rhs in
                let lOrder = lhs.value.sortOrder.flatMap { $0.isFinite ? $0 : nil } ?? Double.infinity
                let rOrder = rhs.value.sortOrder.flatMap { $0.isFinite ? $0 : nil } ?? Double.infinity
                if lOrder != rOrder {
                    return lOrder < rOrder
                }
                return lhs.updatedAt > rhs.updatedAt
            }
        case .dueDate:
            return tasks.sorted { lhs, rhs in
                let lDate = lhs.value.dueDateKey ?? "9999-99-99"
                let rDate = rhs.value.dueDateKey ?? "9999-99-99"
                if lDate != rDate { return lDate < rDate }
                if lhs.value.isImportant != rhs.value.isImportant {
                    return lhs.value.isImportant
                }
                return lhs.updatedAt > rhs.updatedAt
            }
        case .importance:
            return tasks.sorted { lhs, rhs in
                if lhs.value.isImportant != rhs.value.isImportant {
                    return lhs.value.isImportant
                }
                return lhs.updatedAt > rhs.updatedAt
            }
        case .updated:
            return tasks.sorted { $0.updatedAt > $1.updatedAt }
        }
    }
}

private struct CompletedSectionHeaderView: View {
    let coordinator: TaskCompletionCoordinator
    let count: Int
    let showCompleted: Bool
    let onToggle: () -> Void

    var body: some View {
        let highlighted = coordinator.completedHeaderHighlighted
        Button(action: onToggle) {
            HStack(spacing: 6) {
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .rotationEffect(.degrees(showCompleted ? 90 : 0))
                Text("已完成")
                    .foregroundStyle(highlighted ? TodoColors.accent : .secondary)
                Text("\(count)")
                    .font(.caption.monospacedDigit().weight(.medium))
                    .foregroundStyle(highlighted ? TodoColors.accent : .secondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(
                        highlighted ? TodoColors.accent.opacity(0.16) : Color(.tertiarySystemFill),
                        in: Capsule()
                    )
                    .scaleEffect(highlighted ? 1.10 : 1.0)
                Spacer()
            }
            .frame(minHeight: 28)
            .foregroundStyle(.secondary)
            .contentShape(Rectangle())
            .animation(.spring(response: 0.28, dampingFraction: 0.65), value: highlighted)
        }
        .buttonStyle(.plain)
        .textCase(nil)
    }
}

private struct CompletedLandedRowBackgroundModifier: ViewModifier {
    let coordinator: TaskCompletionCoordinator
    let taskId: String

    func body(content: Content) -> some View {
        let isHighlighted = coordinator.recentlyLandedCompletedId == taskId
        content.listRowBackground(
            isHighlighted ? TodoColors.accent.opacity(0.09) : nil
        )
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
