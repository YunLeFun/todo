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
    let onRequestNewGroupForList: (TodoListItem) -> Void
    let onRenameGroup: (TodoListGroupRef) -> Void
    let onUngroup: (TodoListGroupRef) -> Void
    let onOpenReorderGroups: ([TodoListGroupBucket]) -> Void
    let onCreateSharedList: () -> Void
    let onJoinSharedList: () -> Void
    let onUndoPayload: (UndoBannerPayload) -> Void

    @Environment(\.openSettings) private var openSettings
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(MacSettingsNavigation.self) private var settingsNavigation: MacSettingsNavigation?
    @FocusState private var isSidebarFocused: Bool
    @State private var navigationWidth: CGFloat?
    @State private var dropTargetedTaskKey: String? = nil
    @State private var dropTargetedGroupId: String? = nil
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
        let counts = TodoOverviewCounts(tasks: snapshot.tasks, today: today, myDayStrategy: myDayStrategy)
        let layout = ListSidebarLayout(snapshot: snapshot)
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
                    badgeTone: .secondary,
                    isDropTargeted: dropTargetedTaskKey == "inbox"
                )
                .dropDestination(for: MacTaskDrag.self) { items, _ in
                    handleTaskDrop(items: items, ontoListId: nil)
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
                ForEach(layout.rows) { row in
                    switch row {
                    case .group(let bucket):
                        groupHeaderRow(bucket: bucket, layout: layout, listCounts: counts.byList)
                    case .list(let list):
                        listRow(list, layout: layout, listCounts: counts.byList)
                    }
                }
                .dropDestination(for: SidebarDrag.self) { items, offset in
                    guard let drag = items.first else { return }
                    withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
                        _ = layout.insert(drag, at: offset, repository: container.repository)
                    }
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
                .padding(.trailing, 14)
            }

            if !hasSharedLists {
                sharedListsSection(authSnapshot: authSnapshot, hasSharedLists: false)
            }
        }
        .listStyle(.sidebar)
        .focused($isSidebarFocused)
        // A non-overlay scrollbar reduces the space available to sidebar rows.
        .onScrollGeometryChange(for: CGFloat.self) { geometry in
            geometry.containerSize.width
        } action: { _, width in
            navigationWidth = width > 0 ? width : nil
        }

        navigation
            .macTopSafeAreaBar(spacing: 0) {
                VStack(spacing: 10) {
                    accountHeader(authSnapshot: authSnapshot, snapshot: snapshot, guestPendingCount: guestPendingCount)
                        .padding(.leading, 2)
                        .padding(.trailing, 6)
                    searchField
                }
                .padding(.horizontal, 10)
                .frame(maxWidth: navigationWidth)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 2)
                .padding(.bottom, 12)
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
        .padding(.horizontal, 9)
        .frame(height: 30)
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
                            let isSelected = activeRoute == .shared(shared.id)
                            Label {
                                HStack {
                                    Text(shared.title)
                                        .fontWeight(isSelected ? .medium : .regular)
                                        .lineLimit(1)
                                    Spacer()
                                    if shared.activeTaskCount > 0 {
                                        Text("\(shared.activeTaskCount)")
                                            .font(.caption.monospacedDigit())
                                            .foregroundStyle(MacRowTint(color: .secondary))
                                    }
                                }
                            } icon: {
                                Image(systemName: "person.2.fill")
                                    .foregroundStyle(MacRowTint(color: TodoColors.inboxTeal))
                            }
                            .modifier(MacSidebarRowHighlight(selected: isSelected, focused: isSidebarFocused))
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
            .padding(.trailing, 14)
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
        layout: ListSidebarLayout,
        listCounts: [String: Int]
    ) -> some View {
        let collapsed = bucket.isCollapsed
        let openCount = collapsed ? bucket.openTaskCount(listCounts: listCounts) : 0
        let targeted = dropTargetedGroupId == bucket.id
        let drag = SidebarDrag.group(id: bucket.id, uid: container.repository.activeUid)
        Label {
            HStack(spacing: 4) {
                Text(bucket.group.name)
                    .lineLimit(1)
                disclosureIndicator(collapsed: collapsed)
                Spacer()
                if targeted {
                    Text("移入")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(TodoColors.accent)
                } else if collapsed && openCount > 0 {
                    Text("\(openCount)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
        } icon: {
            Image(systemName: targeted ? "folder.badge.plus" : "folder")
                .foregroundStyle(targeted ? TodoColors.accent : Color.secondary)
        }
        // Only the center of a folder accepts a list. Its edges belong to the insertion line.
        .fixedSize(horizontal: false, vertical: true)
        .frame(height: 14)
        .contentShape(Rectangle())
        .dropDestination(for: SidebarListDrag.self) { items, _ in
            guard let item = items.first else { return false }
            return move(.list(item), to: bucket.id, before: nil)
        } isTargeted: { targeted in
            if targeted {
                dropTargetedGroupId = bucket.id
            } else if dropTargetedGroupId == bucket.id {
                dropTargetedGroupId = nil
            }
        }
        .frame(minHeight: 24)
        .contentShape(Rectangle())
        .background(MacSidebarGroupClick { toggleGroup(bucket.id) }.allowsHitTesting(false))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text("\(bucket.group.name)，\(collapsed ? "已折叠" : "已展开")"))
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { toggleGroup(bucket.id) }
        .accessibilityActions { moveActions(drag, siblings: layout.roots) }
        .modifier(MacSidebarRowHighlight(selected: false, focused: false, isDropTargeted: targeted))
        .accessibilityIdentifier("mac_sidebar_group_\(bucket.id)")
        .draggable(drag)
        .contextMenu {
            Button("在此分组新建清单") {
                onCreateList(bucket.group)
            }
            moveActions(drag, siblings: layout.roots)
            if layout.groups.count > 1 {
                Button("调整分组顺序…") {
                    onOpenReorderGroups(layout.groups)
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

    private func toggleGroup(_ id: String) {
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
            container.repository.toggleListGroupCollapsed(groupId: id)
        }
    }

    private func listRow(
        _ list: TodoListItem,
        layout: ListSidebarLayout,
        listCounts: [String: Int]
    ) -> some View {
        let drag = SidebarListDrag(listId: list.id, uid: container.repository.activeUid)
        return sidebarPersonalRow(
            filter: .customList(list.id),
            titleOverride: list.value.title,
            count: listCounts[list.id, default: 0],
            badgeTone: .secondary,
            indented: list.sidebarGroup?.id != nil,
            isDropTargeted: dropTargetedTaskKey == list.id
        )
        .accessibilityIdentifier("mac_sidebar_list_\(list.id)")
        .accessibilityActions {
            moveActions(.list(drag), groupId: list.sidebarGroup?.id, siblings: layout.siblings(in: list.sidebarGroup?.id))
        }
        .draggable(drag)
        .dropDestination(for: MacTaskDrag.self) { items, _ in
            handleTaskDrop(items: items, ontoListId: list.id)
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
            let groupId = list.sidebarGroup?.id
            moveActions(.list(drag), groupId: groupId, siblings: layout.siblings(in: groupId))
            if !layout.groups.isEmpty {
                Menu("移到分组上方") {
                    ForEach(layout.groups) { bucket in
                        Button(bucket.group.name) {
                            move(.list(drag), before: .group(bucket.id))
                        }
                        .accessibilityIdentifier("mac_sidebar_place_before_\(bucket.id)")
                    }
                }
                .accessibilityIdentifier("mac_sidebar_place_before_group")
            }
            listActions(list, drag: .list(drag), layout: layout)
        }
    }

    @ViewBuilder
    private func moveActions(
        _ drag: SidebarDrag, groupId: String? = nil, siblings: [ListSidebarItemID]
    ) -> some View {
        if let index = siblings.firstIndex(of: drag.id) {
            let isGroup = drag.id.groupID != nil
            if index > 0 {
                Button(isGroup ? "上移分组" : "上移清单") {
                    move(drag, to: groupId, before: siblings[index - 1])
                }
                .accessibilityIdentifier(isGroup ? "mac_sidebar_group_move_up" : "mac_sidebar_list_move_up")
            }
            if index + 1 < siblings.count {
                Button(isGroup ? "下移分组" : "下移清单") {
                    move(drag, to: groupId, before: index + 2 < siblings.count ? siblings[index + 2] : nil)
                }
                .accessibilityIdentifier(isGroup ? "mac_sidebar_group_move_down" : "mac_sidebar_list_move_down")
            }
        }
    }

    @discardableResult
    private func move(_ drag: SidebarDrag, to groupId: String? = nil, before next: ListSidebarItemID?) -> Bool {
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
            drag.move(to: groupId, before: next, repository: container.repository)
        }
    }

    @ViewBuilder
    private func listActions(
        _ list: TodoListItem,
        drag: SidebarDrag,
        layout: ListSidebarLayout
    ) -> some View {
        Menu("移动到分组") {
            if let groupId = list.sidebarGroup?.id {
                Button("移出分组") {
                    move(drag, before: layout.itemAfterGroup(groupId))
                }
                Divider()
            }
            ForEach(layout.groups) { bucket in
                Button {
                    if list.sidebarGroup?.id != bucket.id {
                        move(drag, to: bucket.id, before: nil)
                    }
                } label: {
                    HStack {
                        Text(bucket.group.name)
                        if list.sidebarGroup?.id == bucket.group.id {
                            Image(systemName: "checkmark")
                        }
                    }
                }
            }
            if !layout.groups.isEmpty {
                Divider()
            }
            Button("新建分组…") {
                onRequestNewGroupForList(list)
            }
        }
        if container.authSnapshot.status == .authenticated {
            Button("复制为共享清单…") {
                onCopyListToShared(list)
            }
        }
        Divider()
        Button("删除清单", role: .destructive) {
            onDeleteList(list)
        }
    }

    private func handleTaskDrop(items: [MacTaskDrag], ontoListId targetListId: String?) -> Bool {
        let repo = container.repository
        guard items.count == 1, let drag = items.first, drag.uid == repo.activeUid else { return false }
        let taskId = drag.id
        guard let task = repo.getTask(taskId: taskId) else { return false }
        let previousListId = task.value.listId
        let originatingUid = repo.activeUid
        guard previousListId != targetListId,
              repo.updateTask(taskId: taskId, listId: .set(targetListId)) != nil
        else { return false }

        TodoFeedbackEngine.shared.playLightTap()
        let targetName = repo.snapshot.listTitle(byId: targetListId) ?? "收集箱"
        onUndoPayload(UndoBannerPayload(
            originatingUid: originatingUid,
            message: "已将「\(task.value.title)」移至「\(targetName)」",
            restoreAction: .movedList(taskId: taskId, previousListId: previousListId)
        ))
        return true
    }

    @ViewBuilder
    private func sidebarPersonalRow(
        filter: TodoFilter,
        titleOverride: String? = nil,
        count: Int,
        badgeTone: Color,
        indented: Bool = false,
        isDropTargeted: Bool = false
    ) -> some View {
        let isSelected = activeRoute == .personal(filter)
        Label {
            HStack {
                Text(titleOverride ?? filter.displayTitle(lists: container.repository.snapshot.lists))
                    .fontWeight(isSelected ? .medium : .regular)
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
        .padding(.leading, indented ? 12 : 0)
        .modifier(MacSidebarRowHighlight(
            selected: isSelected,
            focused: isSidebarFocused,
            isDropTargeted: isDropTargeted
        ))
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
                        size: 34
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
                    Text(TodoAuthErrorLocalization.reauthActionButton())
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
            return TodoAuthErrorLocalization.reauthSidebarSubtitle()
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
