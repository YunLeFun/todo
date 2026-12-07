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
    let onToggleComplete: (TodoTaskItem) -> Void
    let onToggleImportant: (TodoTaskItem) -> Void
    let onToggleMyDay: (TodoTaskItem) -> Void
    let onDeleteTask: (TodoTaskItem) -> Void
    let onSelectTask: (TodoTaskItem) -> Void
    let onQuickAdd: (_ title: String, _ listId: String?, _ important: Bool, _ dueDateKey: String?, _ myDayDate: String?) -> Bool
    let onRenameCustomList: ((_ listId: String) -> Void)?
    let onDeleteCustomList: ((_ listId: String) -> Void)?
    var onMoveTasks: ((_ orderedTasks: [TodoTaskItem], _ fromOffsets: IndexSet, _ toOffset: Int) -> Void)? = nil

    @State private var showCompleted: Bool = false
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let today = Date()
        let todayKey = TodoDateUtils.todayKey(today: today)
        let filtered = filterTasks(snapshot.tasks, filter: filter, todayKey: todayKey, today: today)
        let activeTasks = sortTasks(filtered.filter { !$0.value.isCompleted }, mode: sortMode)
        let completedTasks = filtered.filter(\.value.isCompleted)
        let listTitlesById = Dictionary(uniqueKeysWithValues: snapshot.lists.map { ($0.id, $0.value.title) })
        let showListChip: Bool = {
            if case .customList = filter { return false }
            return true
        }()
        let showMyDayBadge: Bool = (filter != .today)

        List {
            Section {
                ViewThemeHeaderCard(
                    title: headerSubtitle,
                    subtitle: "\(activeTasks.count) 项待处理",
                    systemImage: themeSymbol,
                    tint: themeTint
                )
            }
            .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 4, trailing: 16))
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)

            if syncState.lastError != nil || !syncState.notices.isEmpty || authSnapshot.status == .reauthRequired {
                Section {
                    SyncBannerView(
                        authSnapshot: authSnapshot,
                        syncState: syncState,
                        onOpenAccount: onOpenAccountSheet,
                        onDismiss: onDismissSyncNotices
                    )
                }
                .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
            }

            if activeTasks.isEmpty && completedTasks.isEmpty {
                Section {
                    ContentUnavailableView {
                        Label(emptyTitle, systemImage: emptySymbol)
                    } description: {
                        Text(emptyDescription)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 32)
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            } else if filter == .planned {
                ForEach(PlannedHorizon.allCases, id: \.self) { horizon in
                    let bucket = activeTasks.filter {
                        TodoDateUtils.bucketForDueDate($0.value.dueDateKey, today: today) == horizon
                    }
                    if !bucket.isEmpty {
                        Section {
                            ForEach(bucket) { task in
                                taskRow(
                                    task,
                                    listTitlesById: listTitlesById,
                                    showListChip: showListChip,
                                    showMyDayBadge: showMyDayBadge
                                )
                            }
                        } header: {
                            HStack {
                                Text(horizon.label)
                                    .foregroundStyle(horizon == .overdue ? TodoColors.overdueRed : .secondary)
                                Spacer()
                                Text("\(bucket.count)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            } else if !activeTasks.isEmpty {
                Section {
                    ForEach(activeTasks) { task in
                        taskRow(
                            task,
                            listTitlesById: listTitlesById,
                            showListChip: showListChip,
                            showMyDayBadge: showMyDayBadge
                        )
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
                        ForEach(completedTasks) { task in
                            taskRow(
                                task,
                                listTitlesById: listTitlesById,
                                showListChip: showListChip,
                                showMyDayBadge: showMyDayBadge
                            )
                        }
                    }
                } header: {
                    Button {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            showCompleted.toggle()
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: showCompleted ? "chevron.down" : "chevron.right")
                                .font(.caption2.weight(.semibold))
                            Text("已完成 \(completedTasks.count)")
                            Spacer()
                        }
                        .foregroundStyle(.secondary)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .listStyle(.insetGrouped)
        .refreshable {
            await onSyncNow()
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            QuickAddBar(activeFilter: filter, lists: snapshot.lists, onSubmit: onQuickAdd)
        }
        .navigationTitle(navigationTitle)
        .navigationBarTitleDisplayMode(.large)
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
                if filter == .today {
                    Button {
                        onOpenSuggestions()
                    } label: {
                        Image(systemName: "sparkles")
                    }
                    .accessibilityLabel("今日建议")
                }

                Menu {
                    Picker("排序方式", selection: $sortMode) {
                        ForEach(TodoSortMode.allCases, id: \.self) { mode in
                            Text(mode.label).tag(mode)
                        }
                    }
                    if case let .customList(listId) = filter {
                        Divider()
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
                    Image(systemName: "arrow.up.arrow.down.circle")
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

    @ViewBuilder
    private func taskRow(
        _ task: TodoTaskItem,
        listTitlesById: [String: String],
        showListChip: Bool,
        showMyDayBadge: Bool
    ) -> some View {
        let listTitle = task.value.listId.flatMap { listTitlesById[$0] }
        let inMyDay = task.value.isInMyDay()
        TaskRowView(
            task: task,
            listTitle: listTitle,
            showListChip: showListChip,
            showMyDayBadge: showMyDayBadge,
            onToggleComplete: { onToggleComplete(task) },
            onToggleImportant: { onToggleImportant(task) },
            onTap: { onSelectTask(task) }
        )
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button {
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                onToggleComplete(task)
            } label: {
                Label(
                    task.value.isCompleted ? "标为未完成" : "完成",
                    systemImage: task.value.isCompleted ? "arrow.uturn.backward" : "checkmark"
                )
            }
            .tint(TodoColors.accent(for: colorScheme))
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
                onDeleteTask(task)
            } label: {
                Label("删除", systemImage: "trash")
            }
            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onToggleMyDay(task)
            } label: {
                Label(inMyDay ? "移出今天" : "我的一天", systemImage: inMyDay ? "sun.max.slash" : "sun.max")
            }
            .tint(TodoColors.importantAmber)
        }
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
                    tint: TodoColors.accent(for: colorScheme),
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
                    .foregroundStyle(TodoColors.accent(for: colorScheme))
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
        case .today: return TodoColors.accent(for: colorScheme)
        case .important: return TodoColors.importantAmber
        case .planned: return TodoColors.plannedPurple
        case .inbox: return TodoColors.inboxTeal
        case .all: return TodoColors.todayGreen
        case .customList: return TodoColors.accent(for: colorScheme)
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
        .padding(12)
        .background(tint.opacity(0.09), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}

private struct SyncBannerView: View {
    let authSnapshot: AuthSnapshot
    let syncState: SyncUiState
    let onOpenAccount: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if authSnapshot.status == .reauthRequired {
                HStack {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(TodoColors.overdueRed)
                    Text(authSnapshot.errorMessage ?? "登录状态已过期，请重新授权云同步。")
                        .font(.caption)
                    Spacer()
                    Button("去处理", action: onOpenAccount)
                        .font(.caption.weight(.semibold))
                }
            } else if let error = syncState.lastError {
                HStack {
                    Image(systemName: "wifi.exclamationmark")
                        .foregroundStyle(TodoColors.importantAmber)
                    Text(error)
                        .font(.caption)
                    Spacer()
                    Button("关闭", action: onDismiss)
                        .font(.caption)
                }
            }
            ForEach(syncState.notices) { notice in
                HStack(alignment: .top) {
                    Image(systemName: notice.kind == .conflict ? "arrow.triangle.merge" : "exclamationmark.circle")
                        .foregroundStyle(notice.kind == .conflict ? TodoColors.importantAmber : TodoColors.overdueRed)
                    Text(notice.message)
                        .font(.caption)
                    Spacer()
                    Button("知道了", action: onDismiss)
                        .font(.caption)
                }
            }
        }
        .padding(12)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}
