import SwiftUI

struct MacTodoSidebarView: View {
    @Bindable var container: TodoAppContainer
    @Binding var activeRoute: WorkspaceRoute
    @Binding var searchText: String
    var isSearchFocused: FocusState<Bool>.Binding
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
    let onUndoPayload: (UndoBannerPayload) -> Void

    @Environment(\.openSettings) private var openSettings
    @Environment(MacSettingsNavigation.self) private var settingsNavigation: MacSettingsNavigation?
    @State private var navigationWidth: CGFloat?
    @State private var dropTargetedTaskKey: String? = nil
    @State private var copiedLoginLink = false
    @State private var copiedLoginLinkResetTask: Task<Void, Never>?
    @AppStorage("yunle.todo.macos.sharedSectionCollapsed")
    private var isSharedSectionCollapsed: Bool = false
    @AppStorage(MyDayDisplayStrategyStorageKeys.preferenceKey, store: TodoConfig.sharedDefaults)
    private var myDayStrategyRaw: String = MyDayDisplayStrategy.includeOverdue.rawValue

    private var myDayStrategy: MyDayDisplayStrategy {
        MyDayDisplayStrategy.fromRaw(myDayStrategyRaw)
    }

    var body: some View {
        let snapshot = container.repository.snapshot
        let authSnapshot = container.authSnapshot
        let today = Date()
        let counts = SidebarCounts(tasks: snapshot.tasks, today: today, myDayStrategy: myDayStrategy)
        let groupBuckets = ListGroupPreferencesStore.buildBuckets(
            lists: snapshot.lists,
            prefs: snapshot.groupPreferences
        )
        let ungroupedLists = snapshot.lists.filter { $0.value.groupId == nil }
        let guestPendingCount = authSnapshot.status == .authenticated
            ? container.repository.localGuestMigratableCount()
            : 0

        let hasSharedLists = authSnapshot.status == .authenticated && !container.sharedListsStore.lists.isEmpty

        let navigation = List(selection: Binding<WorkspaceRoute?>(
            get: { activeRoute },
            set: { next in
                if let next {
                    activeRoute = next
                }
            }
        )) {
            Section {
                sidebarPersonalRow(
                    filter: .today,
                    count: counts.today,
                    badgeTone: .secondary
                )
                sidebarPersonalRow(
                    filter: .important,
                    count: counts.important,
                    badgeTone: .secondary
                )
                sidebarPersonalRow(
                    filter: .planned,
                    count: counts.planned,
                    badgeTone: counts.hasOverdue ? TodoColors.overdueRed : .secondary
                )
                sidebarPersonalRow(
                    filter: .all,
                    count: counts.all,
                    badgeTone: .secondary
                )
                sidebarPersonalRow(
                    filter: .inbox,
                    count: counts.inbox,
                    badgeTone: .secondary
                )
                .background(
                    RoundedRectangle(cornerRadius: 6)
                        .fill(dropTargetedTaskKey == "inbox" ? TodoColors.accent.opacity(0.16) : .clear)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6)
                        .strokeBorder(dropTargetedTaskKey == "inbox" ? TodoColors.accent.opacity(0.6) : .clear, lineWidth: 1)
                )
                .dropDestination(for: String.self) { items, _ in
                    handleTaskOrListDrop(items: items, ontoListId: nil, groupOfList: nil)
                } isTargeted: { targeted in
                    if targeted {
                        dropTargetedTaskKey = "inbox"
                    } else if dropTargetedTaskKey == "inbox" {
                        dropTargetedTaskKey = nil
                    }
                }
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
                        listCounts: counts.byList
                    )
                    if !bucket.isCollapsed {
                        ForEach(bucket.lists) { list in
                            customListSidebarRow(
                                list: list,
                                listCounts: counts.byList,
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
                        listCounts: counts.byList,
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
                .padding(.trailing, 8)
            }

            if !hasSharedLists {
                sharedListsSection(authSnapshot: authSnapshot, hasSharedLists: false)
            }
        }
        .listStyle(.sidebar)
        // A non-overlay scrollbar reduces the space available to sidebar rows.
        .onScrollGeometryChange(for: CGFloat.self) { geometry in
            geometry.containerSize.width
        } action: { _, width in
            navigationWidth = width > 0 ? width : nil
        }

        VStack(spacing: 0) {
            VStack(spacing: 12) {
                accountHeader(authSnapshot: authSnapshot, snapshot: snapshot, guestPendingCount: guestPendingCount)
                searchField
            }
            .padding(.horizontal, 10)
            .frame(maxWidth: navigationWidth)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 6)
            .padding(.bottom, 8)
            navigation
        }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .frame(width: 18)
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            TextField("搜索", text: $searchText)
                .textFieldStyle(.plain)
                .focused(isSearchFocused)
                .onExitCommand {
                    searchText = ""
                    isSearchFocused.wrappedValue = false
                }
            if !searchText.isEmpty {
                Button {
                    searchText = ""
                    isSearchFocused.wrappedValue = true
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("清除搜索")
            }
        }
        .padding(.horizontal, 10)
        .frame(height: 32)
        .macInputSurface(isFocused: isSearchFocused.wrappedValue)
        .help("在当前视图中搜索待办 (⌘F)")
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
                                    .foregroundStyle(MacRowTint(color: TodoColors.inboxTeal))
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
                .disabled(authSnapshot.busy)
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
                            Text("共享项目清单")
                            disclosureIndicator(collapsed: isSharedSectionCollapsed)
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

                Spacer(minLength: 0)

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
            .padding(.trailing, 8)
        }
    }

    private func disclosureIndicator(collapsed: Bool) -> some View {
        Image(systemName: "chevron.right")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(.secondary)
            .rotationEffect(.degrees(collapsed ? 0 : 90))
            .frame(width: 10)
    }

    @ViewBuilder
    private func groupHeaderRow(
        bucket: TodoListGroupBucket,
        index: Int,
        total: Int,
        allBuckets: [TodoListGroupBucket],
        listCounts: [String: Int]
    ) -> some View {
        let collapsed = bucket.isCollapsed
        let openCount = collapsed ? bucket.lists.reduce(0) { $0 + listCounts[$1.id, default: 0] } : 0
        Button {
            withAnimation(.easeInOut(duration: 0.18)) {
                container.repository.toggleListGroupCollapsed(groupId: bucket.group.id)
            }
        } label: {
            Label {
                HStack(spacing: 4) {
                    Text(bucket.group.name)
                        .lineLimit(1)
                    disclosureIndicator(collapsed: collapsed)
                    Spacer()
                    if collapsed && openCount > 0 {
                        Text("\(openCount)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }
            } icon: {
                Image(systemName: "folder")
                    .foregroundStyle(.secondary)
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
        listCounts: [String: Int],
        authSnapshot: AuthSnapshot,
        groupBuckets: [TodoListGroupBucket],
        indented: Bool
    ) -> some View {
        let count = listCounts[list.id, default: 0]
        let listGroupRef: TodoListGroupRef? = {
            if let groupId = list.value.groupId,
               let bucket = groupBuckets.first(where: { $0.group.id == groupId })
            {
                return bucket.group
            }
            return nil
        }()
        sidebarPersonalRow(
            filter: .customList(list.id),
            titleOverride: list.value.title,
            count: count,
            badgeTone: .secondary
        )
        .padding(.leading, indented ? 10 : 0)
        .background(
            RoundedRectangle(cornerRadius: 6)
                .fill(dropTargetedTaskKey == list.id ? TodoColors.accent.opacity(0.16) : .clear)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 6)
                .strokeBorder(dropTargetedTaskKey == list.id ? TodoColors.accent.opacity(0.6) : .clear, lineWidth: 1)
        )
        .draggable("list:\(list.id)")
        .dropDestination(for: String.self) { items, _ in
            handleTaskOrListDrop(items: items, ontoListId: list.id, groupOfList: listGroupRef)
        } isTargeted: { targeted in
            if targeted {
                dropTargetedTaskKey = list.id
            } else if dropTargetedTaskKey == list.id {
                dropTargetedTaskKey = nil
            }
        }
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

    private func handleTaskOrListDrop(items: [String], ontoListId targetListId: String?, groupOfList: TodoListGroupRef?) -> Bool {
        guard let payload = items.first else { return false }
        if payload.hasPrefix("task:") {
            let taskId = String(payload.dropFirst("task:".count))
            guard let task = container.repository.getTask(taskId: taskId) else { return false }
            let previousListId = task.value.listId
            guard previousListId != targetListId else { return false }
            let originatingUid = container.repository.activeUid
            if container.repository.updateTask(taskId: taskId, listId: .set(targetListId)) != nil {
                TodoFeedbackEngine.shared.playLightTap()
                let targetName = targetListId.flatMap { id in
                    container.repository.snapshot.lists.first(where: { $0.id == id })?.value.title
                } ?? "收集箱"
                onUndoPayload(UndoBannerPayload(
                    originatingUid: originatingUid,
                    message: "已将「\(task.value.title)」移至「\(targetName)」",
                    restoreAction: .movedList(taskId: taskId, previousListId: previousListId)
                ))
                return true
            }
            return false
        }
        if payload.hasPrefix("list:"), let groupOfList {
            let draggedListId = String(payload.dropFirst("list:".count))
            guard draggedListId != targetListId else { return false }
            _ = container.repository.setListGroup(listId: draggedListId, group: groupOfList)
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
                        .foregroundStyle(MacRowTint(color: badgeTone))
                }
            }
        } icon: {
            Image(systemName: filter.symbolName)
                .foregroundStyle(MacRowTint(color: MacTodoFilterHelper.tint(for: filter)))
        }
        .tag(WorkspaceRoute.personal(filter))
    }

    @ViewBuilder
    private func accountHeader(
        authSnapshot: AuthSnapshot,
        snapshot: TodoUiSnapshot,
        guestPendingCount: Int
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                if authSnapshot.status != .guest, let uid = authSnapshot.uid {
                    MacSharedMemberAvatar(
                        displayName: authSnapshot.displayName,
                        uid: uid,
                        avatarUrl: authSnapshot.avatarUrl,
                        size: 36
                    )
                    .id(uid)
                    .accessibilityHidden(true)
                } else {
                    Image(systemName: "person.crop.circle.fill")
                        .font(.system(size: 34))
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                }

                VStack(alignment: .leading, spacing: 2) {
                    Text(statusTitle(for: authSnapshot))
                        .font(.headline)
                        .lineLimit(1)
                    Text(statusSubtitle(for: authSnapshot, snapshot: snapshot))
                        .font(.caption)
                        .foregroundStyle(authSnapshot.status == .reauthRequired ? TodoColors.overdueRed : .secondary)
                        .lineLimit(1)
                }

                Spacer(minLength: 0)

                if authSnapshot.status == .guest {
                    if authSnapshot.busy {
                        ProgressView()
                            .controlSize(.small)
                            .accessibilityLabel("正在登录")
                    } else {
                        Button("登录") {
                            Task { await container.startLogin(switchAccount: false) }
                        }
                        .macGlassProminentButtonStyle()
                        .controlSize(.small)
                    }
                } else {
                    Button {
                        if authSnapshot.status == .reauthRequired {
                            settingsNavigation?.select(.account)
                        }
                        openSettings()
                    } label: {
                        Image(systemName: "gearshape")
                    }
                    .buttonStyle(.borderless)
                    .help("账号与设置 (⌘,)")
                }
            }

            if let loginURL = container.pendingLoginURL {
                HStack(spacing: 6) {
                    Button("打开浏览器") {
                        _ = container.reopenPendingLoginInBrowser()
                    }
                    .macGlassButtonStyle()
                    .controlSize(.mini)
                    .accessibilityIdentifier("mac_sidebar_reopen_login_button")

                    Button(copiedLoginLink ? "已复制" : "复制链接") {
                        copyLoginURL(loginURL)
                    }
                    .macGlassButtonStyle()
                    .controlSize(.mini)
                    .accessibilityIdentifier("mac_sidebar_copy_login_link_button")

                    Spacer(minLength: 0)

                    Button("取消") {
                        container.cancelLogin()
                    }
                    .buttonStyle(.borderless)
                    .controlSize(.mini)
                    .accessibilityIdentifier("mac_sidebar_cancel_login_button")
                }
            } else if authSnapshot.status == .guest,
                      !authSnapshot.busy,
                      let authError = authSnapshot.errorMessage,
                      !authError.isEmpty
            {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption2)
                        .foregroundStyle(TodoColors.overdueRed)
                        .padding(.top, 1)
                    Text(authError)
                        .font(.caption2)
                        .foregroundStyle(TodoColors.overdueRed)
                        .lineLimit(3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button {
                        container.authManager.clearError()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("关闭登录错误提示")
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
                .macGlassButtonStyle()
                .controlSize(.mini)
                .disabled(authSnapshot.busy)
            }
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

    private func copyLoginURL(_ url: URL) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(url.absoluteString, forType: .string)
        copiedLoginLink = true
        copiedLoginLinkResetTask?.cancel()
        copiedLoginLinkResetTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(1500))
            guard !Task.isCancelled else { return }
            copiedLoginLink = false
        }
    }

    private func statusSubtitle(for auth: AuthSnapshot, snapshot: TodoUiSnapshot) -> String {
        if auth.busy {
            return container.pendingLoginURL != nil ? "请在浏览器中完成登录…" : "正在验证并登录…"
        }
        switch auth.status {
        case .guest:
            return "登录后可云同步"
        case .reauthRequired:
            return "登录已过期，需重新授权"
        case .authenticated:
            let state = container.repository.syncState
            if let issue = MacSyncIssue(offline: container.isOffline, state: state, snapshot: snapshot) {
                return issue.title
            }
            if state.isSyncing {
                return "正在同步…"
            }
            if snapshot.pendingMutationCount > 0 {
                return "待同步 \(snapshot.pendingMutationCount) 项"
            }
            return "云同步已就绪"
        }
    }
}

private struct SidebarCounts {
    var today = 0
    var important = 0
    var planned = 0
    var hasOverdue = false
    var inbox = 0
    var all = 0
    var byList: [String: Int] = [:]

    init(tasks: [TodoTaskItem], today date: Date, myDayStrategy: MyDayDisplayStrategy = .includeOverdue) {
        for item in tasks where !item.value.isCompleted {
            let task = item.value
            all += 1
            if task.matchesMyDayStrategy(myDayStrategy, today: date) { today += 1 }
            if task.isImportant { important += 1 }
            if let due = task.dueDateKey {
                planned += 1
                if !hasOverdue {
                    hasOverdue = TodoDateUtils.bucketForDueDate(due, today: date) == .overdue
                }
            }
            if let id = task.listId {
                byList[id, default: 0] += 1
            } else {
                inbox += 1
            }
        }
    }
}
