import SwiftUI

struct MacTodoSidebarView: View {
    @Bindable var container: TodoAppContainer
    @Binding var activeRoute: WorkspaceRoute
    let onCreateList: (TodoListGroupRef?) -> Void
    let onRenameList: (TodoListItem) -> Void
    let onDeleteList: (TodoListItem) -> Void
    let onCopyListToShared: (TodoListItem) -> Void
    let onAssignListGroup: (TodoListItem, TodoListGroupRef?) -> Void
    let onRequestNewGroupForList: (TodoListItem) -> Void
    let onRenameGroup: (TodoListGroupRef) -> Void
    let onUngroup: (TodoListGroupRef) -> Void
    let onOpenReorderGroups: ([TodoListGroupBucket]) -> Void
    let onCreateSharedList: () -> Void
    let onJoinSharedList: () -> Void

    @Environment(\.openSettings) private var openSettings
    @AppStorage("yunle.todo.macos.sharedSectionCollapsed")
    private var isSharedSectionCollapsed: Bool = false

    var body: some View {
        let snapshot = container.repository.snapshot
        let authSnapshot = container.authSnapshot
        let today = Date()
        let activeTasks = snapshot.tasks.filter { !$0.value.isCompleted }

        let todayCount = activeTasks.count { $0.value.isTodayOrMyDay(today: today) }
        let importantCount = activeTasks.count { $0.value.isImportant }
        let plannedCount = activeTasks.count { $0.value.dueDateKey != nil }
        let overdueCount = activeTasks.count {
            TodoDateUtils.bucketForDueDate($0.value.dueDateKey, today: today) == .overdue
        }
        let inboxCount = activeTasks.count { $0.value.listId == nil }
        let allCount = activeTasks.count
        let groupBuckets = ListGroupPreferencesStore.buildBuckets(
            lists: snapshot.lists,
            prefs: snapshot.groupPreferences
        )
        let ungroupedLists = snapshot.lists.filter { $0.value.groupId == nil }
        let guestPendingCount = authSnapshot.status == .authenticated
            ? container.repository.localGuestMigratableCount()
            : 0

        let hasSharedLists = authSnapshot.status == .authenticated && !container.sharedListsStore.lists.isEmpty

        List(selection: Binding<WorkspaceRoute?>(
            get: { activeRoute },
            set: { next in
                if let next {
                    activeRoute = next
                }
            }
        )) {
            Section {
                accountStatusCard(authSnapshot: authSnapshot, snapshot: snapshot, guestPendingCount: guestPendingCount)
                    .listRowInsets(EdgeInsets(top: 4, leading: 4, bottom: 4, trailing: 4))
                    .listRowSeparator(.hidden)
            }

            Section("智能视图") {
                sidebarPersonalRow(
                    filter: .today,
                    count: todayCount,
                    badgeTone: .secondary
                )
                sidebarPersonalRow(
                    filter: .important,
                    count: importantCount,
                    badgeTone: .secondary
                )
                sidebarPersonalRow(
                    filter: .planned,
                    count: plannedCount,
                    badgeTone: overdueCount > 0 ? TodoColors.overdueRed : .secondary
                )
                sidebarPersonalRow(
                    filter: .all,
                    count: allCount,
                    badgeTone: .secondary
                )
                sidebarPersonalRow(
                    filter: .inbox,
                    count: inboxCount,
                    badgeTone: .secondary
                )
            }

            if hasSharedLists {
                sharedListsSection(authSnapshot: authSnapshot, hasSharedLists: true)
            }

            Section {
                ForEach(Array(groupBuckets.enumerated()), id: \.element.group.id) { index, bucket in
                    groupHeaderRow(
                        bucket: bucket,
                        index: index,
                        total: groupBuckets.count,
                        allBuckets: groupBuckets,
                        activeTasks: activeTasks
                    )
                    if !bucket.isCollapsed {
                        ForEach(bucket.lists) { list in
                            customListSidebarRow(
                                list: list,
                                activeTasks: activeTasks,
                                authSnapshot: authSnapshot,
                                groupBuckets: groupBuckets,
                                indented: true
                            )
                        }
                    }
                }

                ForEach(ungroupedLists) { list in
                    customListSidebarRow(
                        list: list,
                        activeTasks: activeTasks,
                        authSnapshot: authSnapshot,
                        groupBuckets: groupBuckets,
                        indented: false
                    )
                }
            } header: {
                HStack {
                    Text("我的清单")
                    Spacer()
                    Button {
                        onCreateList(nil)
                    } label: {
                        Image(systemName: "plus")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderless)
                    .help("新建清单 (⇧⌘N)")
                }
            }

            if !hasSharedLists {
                sharedListsSection(authSnapshot: authSnapshot, hasSharedLists: false)
            }
        }
        .listStyle(.sidebar)
    }

    @ViewBuilder
    private func sharedListsSection(authSnapshot: AuthSnapshot, hasSharedLists: Bool) -> some View {
        Section {
            if authSnapshot.status == .authenticated {
                if hasSharedLists {
                    if !isSharedSectionCollapsed {
                        ForEach(container.sharedListsStore.lists) { shared in
                            Label {
                                HStack {
                                    Text(shared.title)
                                        .lineLimit(1)
                                    Spacer()
                                    if shared.activeTaskCount > 0 {
                                        Text("\(shared.activeTaskCount)")
                                            .font(.caption.monospacedDigit())
                                            .foregroundStyle(.secondary)
                                    }
                                }
                            } icon: {
                                Image(systemName: "person.2.fill")
                                    .foregroundStyle(TodoColors.inboxTeal)
                            }
                            .tag(WorkspaceRoute.shared(shared.id))
                        }
                    }
                } else {
                    Text("暂无共享项目清单")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } else {
                Button {
                    Task { await container.startLogin(switchAccount: false) }
                } label: {
                    Label("登录后开启共享清单", systemImage: "person.2")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }
        } header: {
            HStack {
                if hasSharedLists {
                    Button {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            isSharedSectionCollapsed.toggle()
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                                .rotationEffect(.degrees(isSharedSectionCollapsed ? 0 : 90))
                                .frame(width: 10)
                            Text("共享项目清单")
                            if isSharedSectionCollapsed {
                                Text("\(container.sharedListsStore.lists.count)")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.tertiary)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                } else {
                    Text("共享项目清单")
                }

                Spacer()

                if authSnapshot.status == .authenticated {
                    Button {
                        onJoinSharedList()
                    } label: {
                        Image(systemName: "link.badge.plus")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderless)
                    .help("通过邀请链接加入 (⇧⌘J)")

                    Button {
                        onCreateSharedList()
                    } label: {
                        Image(systemName: "plus")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderless)
                    .help("新建共享清单")
                }
            }
        }
    }

    @ViewBuilder
    private func groupHeaderRow(
        bucket: TodoListGroupBucket,
        index: Int,
        total: Int,
        allBuckets: [TodoListGroupBucket],
        activeTasks: [TodoTaskItem]
    ) -> some View {
        let collapsed = bucket.isCollapsed
        let openCount = collapsed ? bucket.openTaskCount(activeTasks: activeTasks) : 0
        Button {
            withAnimation(.easeInOut(duration: 0.18)) {
                container.repository.toggleListGroupCollapsed(groupId: bucket.group.id)
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .rotationEffect(.degrees(collapsed ? 0 : 90))
                    .frame(width: 12)
                Image(systemName: "folder")
                    .foregroundStyle(.secondary)
                Text(bucket.group.name)
                    .font(.subheadline.weight(.medium))
                    .lineLimit(1)
                Spacer()
                if collapsed && openCount > 0 {
                    Text("\(openCount)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .draggable("group:\(bucket.group.id)")
        .dropDestination(for: String.self) { items, _ in
            handleDrop(items: items, ontoGroup: bucket, allBuckets: allBuckets)
        }
        .contextMenu {
            Button("在此分组新建清单") {
                onCreateList(bucket.group)
            }
            if index > 0 {
                Button("上移分组") {
                    container.repository.moveListGroup(groupId: bucket.group.id, direction: -1)
                }
            }
            if index < total - 1 {
                Button("下移分组") {
                    container.repository.moveListGroup(groupId: bucket.group.id, direction: 1)
                }
            }
            if total > 1 {
                Button("调整分组顺序…") {
                    onOpenReorderGroups(allBuckets)
                }
            }
            Divider()
            Button("重命名分组") {
                onRenameGroup(bucket.group)
            }
            Button("解散分组", role: .destructive) {
                onUngroup(bucket.group)
            }
        }
    }

    @ViewBuilder
    private func customListSidebarRow(
        list: TodoListItem,
        activeTasks: [TodoTaskItem],
        authSnapshot: AuthSnapshot,
        groupBuckets: [TodoListGroupBucket],
        indented: Bool
    ) -> some View {
        let count = activeTasks.count { $0.value.listId == list.id }
        sidebarPersonalRow(
            filter: .customList(list.id),
            titleOverride: list.value.title,
            count: count,
            badgeTone: .secondary
        )
        .padding(.leading, indented ? 10 : 0)
        .draggable("list:\(list.id)")
        .contextMenu {
            Button("重命名清单") {
                onRenameList(list)
            }
            Menu("移动到分组") {
                if list.value.groupId != nil {
                    Button("移出分组") {
                        onAssignListGroup(list, nil)
                    }
                    Divider()
                }
                ForEach(groupBuckets) { bucket in
                    Button {
                        onAssignListGroup(list, bucket.group)
                    } label: {
                        HStack {
                            Text(bucket.group.name)
                            if list.value.groupId == bucket.group.id {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
                if !groupBuckets.isEmpty {
                    Divider()
                }
                Button("新建分组…") {
                    onRequestNewGroupForList(list)
                }
            }
            if authSnapshot.status == .authenticated {
                Button("复制为共享清单…") {
                    onCopyListToShared(list)
                }
            }
            Divider()
            Button("删除清单", role: .destructive) {
                onDeleteList(list)
            }
        }
    }

    private func handleDrop(items: [String], ontoGroup targetBucket: TodoListGroupBucket, allBuckets: [TodoListGroupBucket]) -> Bool {
        guard let payload = items.first else { return false }
        if payload.hasPrefix("group:") {
            let draggedGroupId = String(payload.dropFirst("group:".count))
            guard draggedGroupId != targetBucket.group.id else { return false }
            let currentIds = allBuckets.map(\.group.id)
            guard let sourceIdx = currentIds.firstIndex(of: draggedGroupId),
                  let targetIdx = currentIds.firstIndex(of: targetBucket.group.id)
            else {
                return false
            }
            var reordered = currentIds
            let moved = reordered.remove(at: sourceIdx)
            reordered.insert(moved, at: targetIdx)
            container.repository.reorderListGroups(orderedIds: reordered)
            return true
        }
        if payload.hasPrefix("list:") {
            let listId = String(payload.dropFirst("list:".count))
            _ = container.repository.setListGroup(listId: listId, group: targetBucket.group)
            return true
        }
        return false
    }

    @ViewBuilder
    private func sidebarPersonalRow(
        filter: TodoFilter,
        titleOverride: String? = nil,
        count: Int,
        badgeTone: Color
    ) -> some View {
        Label {
            HStack {
                Text(titleOverride ?? filter.displayTitle(lists: container.repository.snapshot.lists))
                    .lineLimit(1)
                Spacer()
                if count > 0 {
                    Text("\(count)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(badgeTone)
                }
            }
        } icon: {
            Image(systemName: filter.symbolName)
                .foregroundStyle(MacTodoFilterHelper.tint(for: filter))
        }
        .tag(WorkspaceRoute.personal(filter))
    }

    @ViewBuilder
    private func accountStatusCard(
        authSnapshot: AuthSnapshot,
        snapshot: TodoUiSnapshot,
        guestPendingCount: Int
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Image(systemName: statusIcon(for: authSnapshot.status))
                    .font(.title3)
                    .foregroundStyle(statusColor(for: authSnapshot.status))
                    .frame(width: 28, height: 28)

                VStack(alignment: .leading, spacing: 2) {
                    Text(statusTitle(for: authSnapshot))
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    Text(statusSubtitle(for: authSnapshot, snapshot: snapshot))
                        .font(.caption2)
                        .foregroundStyle(authSnapshot.status == .reauthRequired ? TodoColors.overdueRed : .secondary)
                        .lineLimit(1)
                }

                Spacer()

                if authSnapshot.status == .guest {
                    Button("登录") {
                        Task { await container.startLogin(switchAccount: false) }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(authSnapshot.busy)
                } else {
                    Button {
                        openSettings()
                    } label: {
                        Image(systemName: "gearshape")
                    }
                    .buttonStyle(.borderless)
                    .help("账号与设置 (⌘,)")
                }
            }

            if guestPendingCount > 0 {
                Button {
                    _ = container.migrateLocalGuestData()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "tray.and.arrow.down.fill")
                            .font(.caption2)
                        Text("发现 \(guestPendingCount) 项本机离线数据，点击合并")
                            .font(.caption2)
                            .lineLimit(1)
                    }
                    .foregroundStyle(TodoColors.todayGreen)
                }
                .buttonStyle(.plain)
            }

            if authSnapshot.status == .reauthRequired {
                Button {
                    Task { await container.startLogin(switchAccount: false) }
                } label: {
                    Text("重新授权以恢复云同步")
                        .font(.caption2.weight(.medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .disabled(authSnapshot.busy)
            }
        }
        .padding(8)
        .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func statusIcon(for status: AuthStatus) -> String {
        switch status {
        case .authenticated: return "checkmark.icloud.fill"
        case .reauthRequired: return "exclamationmark.icloud.fill"
        case .guest: return "desktopcomputer"
        }
    }

    private func statusColor(for status: AuthStatus) -> Color {
        switch status {
        case .authenticated: return TodoColors.todayGreen
        case .reauthRequired: return TodoColors.overdueRed
        case .guest: return TodoColors.accent
        }
    }

    private func statusTitle(for auth: AuthSnapshot) -> String {
        switch auth.status {
        case .guest:
            return "本地离线模式"
        case .authenticated, .reauthRequired:
            let name = auth.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
            return (name?.isEmpty == false) ? name! : "云乐坊账号"
        }
    }

    private func statusSubtitle(for auth: AuthSnapshot, snapshot: TodoUiSnapshot) -> String {
        switch auth.status {
        case .guest:
            return "仅保存在本机 · 登录后可云同步"
        case .reauthRequired:
            return "登录已过期，需重新授权"
        case .authenticated:
            if container.repository.syncState.isSyncing {
                return "正在同步…"
            }
            if snapshot.pendingMutationCount > 0 {
                return "待同步 \(snapshot.pendingMutationCount) 项"
            }
            return "云同步已就绪"
        }
    }
}
