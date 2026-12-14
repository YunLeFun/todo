import SwiftUI

struct ListsOverviewView: View {
    let snapshot: TodoUiSnapshot
    let syncState: SyncUiState
    let authSnapshot: AuthSnapshot
    @Bindable var sharedStore: SharedListsStore
    @Binding var activeRoute: WorkspaceRoute
    let isSidebarMode: Bool
    let onSelectRoute: (WorkspaceRoute) -> Void
    let onOpenCreateSharedList: () -> Void
    let onCopyListToShared: (_ listId: String) -> Void
    let onOpenJoinSharedList: () -> Void
    let onOpenSharedHelp: () -> Void
    let onCreateList: (_ title: String, _ group: TodoListGroupRef?) -> Void
    let onRenameList: (_ listId: String, _ newTitle: String) -> Void
    let onAssignListGroup: (_ listId: String, _ group: TodoListGroupRef?) -> Void
    let onDeleteList: (_ listId: String) -> Void
    let onRenameGroup: (_ groupId: String, _ newName: String) -> Void
    let onUngroup: (_ groupId: String) -> Void
    let onToggleGroupCollapsed: (_ groupId: String) -> Void
    let onMoveGroup: (_ groupId: String, _ direction: Int) -> Void
    let onReorderGroups: (_ orderedIds: [String]) -> Void
    let onOpenAccountSheet: () -> Void
    let onOpenQuickAdd: () -> Void
    let onToggleComplete: (TodoTaskItem) -> Void
    let onToggleImportant: (TodoTaskItem) -> Void
    let onSelectTask: (TodoTaskItem) -> Void

    @State private var searchText: String = ""

    @State private var isReorderingGroups: Bool = false
    @State private var reorderDraftGroups: [TodoListGroupRef] = []

    @State private var isCreatingList: Bool = false
    @State private var newListTitle: String = ""
    @State private var newListGroupId: String?

    @State private var renamingList: TodoListItem?
    @State private var renameListText: String = ""

    @State private var groupingList: TodoListItem?
    @State private var newGroupNameText: String = ""

    @State private var deletingList: TodoListItem?

    @State private var renamingGroup: TodoListGroupRef?
    @State private var renameGroupText: String = ""

    @FocusState private var isNewListTitleFocused: Bool
    @FocusState private var isNewGroupNameFocused: Bool

    @State private var searchCelebrationTriggers: [String: Int] = [:]

    var body: some View {
        let today = Date()
        let activeTasks = snapshot.tasks.filter { !$0.value.isCompleted }
        let listTitlesById = Dictionary(snapshot.lists.map { ($0.id, $0.value.title) }, uniquingKeysWith: { _, latest in latest })
        let trimmedQuery = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        let matches: [TodoTaskItem] = trimmedQuery.isEmpty ? [] : snapshot.tasks.filter { task in
            TodoSearchHelper.matches(task, query: trimmedQuery, listTitles: listTitlesById)
        }

        let groupBuckets = ListGroupPreferencesStore.buildBuckets(
            lists: snapshot.lists,
            prefs: snapshot.groupPreferences
        )
        let ungroupedLists = snapshot.lists.filter { $0.value.groupId == nil }

        Group {
            if !trimmedQuery.isEmpty && matches.isEmpty {
                ContentUnavailableView.search(text: trimmedQuery)
            } else if isSidebarMode {
                List(selection: sidebarSelection) {
                    listContent(
                        today: today,
                        activeTasks: activeTasks,
                        listTitlesById: listTitlesById,
                        trimmedQuery: trimmedQuery,
                        matches: matches,
                        groupBuckets: groupBuckets,
                        ungroupedLists: ungroupedLists
                    )
                }
                .listStyle(.sidebar)
            } else {
                List {
                    listContent(
                        today: today,
                        activeTasks: activeTasks,
                        listTitlesById: listTitlesById,
                        trimmedQuery: trimmedQuery,
                        matches: matches,
                        groupBuckets: groupBuckets,
                        ungroupedLists: ungroupedLists
                    )
                }
                .listStyle(.insetGrouped)
            }
        }
        .listSectionSpacing(.compact)
        .scrollDismissesKeyboard(.interactively)
        .searchable(text: $searchText, prompt: "搜索待办、备注、标签或子步骤")
        .navigationTitle("云待办")
        .toolbar {
            ToolbarItemGroup(placement: .bottomBar) {
                Button {
                    onOpenQuickAdd()
                } label: {
                    Label("新待办", systemImage: "plus.circle.fill")
                        .fontWeight(.semibold)
                }
                .accessibilityLabel("快速添加待办")

                Spacer()

                Button("添加清单") {
                    newListTitle = ""
                    newListGroupId = nil
                    isCreatingList = true
                }
            }
        }
        .sheet(isPresented: $isCreatingList) {
            NavigationStack {
                Form {
                    Section("清单名称") {
                        TextField("例如：工作、购物、周末计划", text: $newListTitle)
                            .focused($isNewListTitleFocused)
                            .submitLabel(.done)
                            .onSubmit {
                                createListFromSheet(groupBuckets: groupBuckets)
                            }
                    }
                    if !groupBuckets.isEmpty {
                        Section("所属分组（可选）") {
                            Picker("分组", selection: $newListGroupId) {
                                Text("不分组").tag(Optional<String>.none)
                                ForEach(groupBuckets, id: \.group.id) { bucket in
                                    Text(bucket.group.name).tag(Optional(bucket.group.id))
                                }
                            }
                        }
                    }
                }
                .scrollDismissesKeyboard(.interactively)
                .navigationTitle("新建清单")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("取消") { isCreatingList = false }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("创建") {
                            createListFromSheet(groupBuckets: groupBuckets)
                        }
                        .fontWeight(.semibold)
                        .disabled(newListTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
                .onAppear {
                    isNewListTitleFocused = true
                }
            }
            .presentationDetents([.medium])
            .presentationDragIndicator(.visible)
        }
        .alert("重命名清单", isPresented: Binding(
            get: { renamingList != nil },
            set: { if !$0 { renamingList = nil } }
        )) {
            TextField("清单名称", text: $renameListText)
            Button("取消", role: .cancel) { renamingList = nil }
            Button("保存") {
                if let list = renamingList {
                    onRenameList(list.id, renameListText)
                }
                renamingList = nil
            }
            .disabled(renameListText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .alert("重命名分组", isPresented: Binding(
            get: { renamingGroup != nil },
            set: { if !$0 { renamingGroup = nil } }
        )) {
            TextField("分组名称", text: $renameGroupText)
            Button("取消", role: .cancel) { renamingGroup = nil }
            Button("保存") {
                if let group = renamingGroup {
                    onRenameGroup(group.id, renameGroupText)
                }
                renamingGroup = nil
            }
            .disabled(renameGroupText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .sheet(item: $groupingList) { list in
            NavigationStack {
                Form {
                    Section("选择已有分组") {
                        Button {
                            onAssignListGroup(list.id, nil)
                            groupingList = nil
                        } label: {
                            HStack {
                                Text("移出分组")
                                Spacer()
                                if list.value.groupId == nil {
                                    Image(systemName: "checkmark")
                                        .foregroundStyle(TodoColors.accent)
                                }
                            }
                        }
                        .foregroundStyle(.primary)

                        ForEach(groupBuckets, id: \.group.id) { bucket in
                            Button {
                                onAssignListGroup(list.id, bucket.group)
                                groupingList = nil
                            } label: {
                                HStack {
                                    Text(bucket.group.name)
                                    Spacer()
                                    if list.value.groupId == bucket.group.id {
                                        Image(systemName: "checkmark")
                                            .foregroundStyle(TodoColors.accent)
                                    }
                                }
                            }
                            .foregroundStyle(.primary)
                        }
                    }

                    Section("或创建新分组") {
                        TextField("输入新分组名称", text: $newGroupNameText)
                            .focused($isNewGroupNameFocused)
                            .submitLabel(.done)
                            .onSubmit {
                                createAndAssignGroup(for: list)
                            }
                        Button("创建并移入") {
                            createAndAssignGroup(for: list)
                        }
                        .disabled(newGroupNameText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
                .scrollDismissesKeyboard(.interactively)
                .navigationTitle("移动「\(list.value.title)」")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { groupingList = nil }
                    }
                }
            }
            .presentationDetents([.medium])
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $isReorderingGroups) {
            NavigationStack {
                List {
                    ForEach(reorderDraftGroups) { group in
                        HStack(spacing: 10) {
                            Image(systemName: "folder")
                                .foregroundStyle(.secondary)
                            Text(group.name)
                            Spacer()
                        }
                    }
                    .onMove { source, destination in
                        reorderDraftGroups.move(fromOffsets: source, toOffset: destination)
                    }
                }
                .environment(\.editMode, .constant(.active))
                .navigationTitle("调整分组顺序")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("取消") { isReorderingGroups = false }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("完成") {
                            onReorderGroups(reorderDraftGroups.map(\.id))
                            isReorderingGroups = false
                        }
                        .fontWeight(.semibold)
                    }
                }
            }
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .confirmationDialog(
            "删除清单「\(deletingList?.value.title ?? "")」？",
            isPresented: Binding(
                get: { deletingList != nil },
                set: { if !$0 { deletingList = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button("删除清单（待办移至收集箱）", role: .destructive) {
                if let list = deletingList {
                    onDeleteList(list.id)
                }
                deletingList = nil
            }
            Button("取消", role: .cancel) { deletingList = nil }
        } message: {
            Text("该清单中的待办不会被删除，将自动移回收集箱。")
        }
    }

    private var sidebarSelection: Binding<WorkspaceRoute?> {
        Binding(
            get: { isSidebarMode ? activeRoute : nil },
            set: { next in
                if let next {
                    onSelectRoute(next)
                }
            }
        )
    }

    private func createListFromSheet(groupBuckets: [TodoListGroupBucket]) {
        let trimmed = newListTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let groupRef = groupBuckets.first { $0.group.id == newListGroupId }?.group
        onCreateList(trimmed, groupRef)
        isCreatingList = false
    }

    private func createAndAssignGroup(for list: TodoListItem) {
        let trimmed = newGroupNameText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let ref = TodoListGroupRef(id: UUID().uuidString.lowercased(), name: trimmed)
        onAssignListGroup(list.id, ref)
        newGroupNameText = ""
        groupingList = nil
    }

    @ViewBuilder
    private func listContent(
        today: Date,
        activeTasks: [TodoTaskItem],
        listTitlesById: [String: String],
        trimmedQuery: String,
        matches: [TodoTaskItem],
        groupBuckets: [TodoListGroupBucket],
        ungroupedLists: [TodoListItem]
    ) -> some View {
        if !trimmedQuery.isEmpty {
            Section("搜索结果（\(matches.count)）") {
                ForEach(matches) { task in
                    TaskRowView(
                        task: task,
                        listTitle: task.value.listId.flatMap { listTitlesById[$0] },
                        showListChip: true,
                        deferredError: snapshot.deferredTaskErrors[task.id],
                        celebrationTrigger: searchCelebrationTriggers[task.id, default: 0],
                        onToggleComplete: { onToggleComplete(task) },
                        onToggleImportant: { onToggleImportant(task) },
                        onTap: { onSelectTask(task) }
                    )
                    .swipeActions(edge: .leading, allowsFullSwipe: true) {
                        Button {
                            if !task.value.isCompleted {
                                searchCelebrationTriggers[task.id, default: 0] += 1
                            }
                            onToggleComplete(task)
                        } label: {
                            Label(
                                task.value.isCompleted ? "标为未完成" : "完成",
                                systemImage: task.value.isCompleted ? "arrow.uturn.backward" : "checkmark"
                            )
                        }
                        .tint(TodoColors.accent)
                    }
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        Button {
                            TodoFeedbackEngine.shared.playLightTap()
                            onToggleImportant(task)
                        } label: {
                            Label(
                                task.value.isImportant ? "取消重要" : "标为重要",
                                systemImage: task.value.isImportant ? "star.slash" : "star.fill"
                            )
                        }
                        .tint(TodoColors.importantAmber)
                    }
                }
            }
        } else {
            Section {
                accountSummaryRow
            }

            Section("智能视图") {
                smartViewRow(
                    filter: .today,
                    title: "我的一天",
                    systemImage: "sun.max.fill",
                    tint: TodoColors.accent,
                    count: activeTasks.filter { $0.value.isTodayOrMyDay(today: today) }.count
                )
                smartViewRow(
                    filter: .important,
                    title: "重要",
                    systemImage: "star.fill",
                    tint: TodoColors.importantAmber,
                    count: activeTasks.filter(\.value.isImportant).count
                )
                smartViewRow(
                    filter: .planned,
                    title: "已计划",
                    systemImage: "calendar",
                    tint: TodoColors.plannedPurple,
                    count: activeTasks.filter { $0.value.dueDateKey != nil }.count
                )
                smartViewRow(
                    filter: .inbox,
                    title: "收集箱",
                    systemImage: "tray.fill",
                    tint: TodoColors.inboxTeal,
                    count: activeTasks.filter { $0.value.listId == nil }.count
                )
                smartViewRow(
                    filter: .all,
                    title: "全部",
                    systemImage: "checklist",
                    tint: TodoColors.todayGreen,
                    count: activeTasks.count
                )
            }

            ForEach(Array(groupBuckets.enumerated()), id: \.element.group.id) { index, bucket in
                let collapsed = bucket.isCollapsed
                let openCount = collapsed ? bucket.openTaskCount(activeTasks: activeTasks) : 0
                Section {
                    if !collapsed {
                        ForEach(bucket.lists) { list in
                            customListRow(list, activeTasks: activeTasks)
                        }
                    }
                } header: {
                    HStack {
                        Button {
                            withAnimation(.easeInOut(duration: 0.18)) {
                                onToggleGroupCollapsed(bucket.group.id)
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "chevron.right")
                                    .font(.caption2.weight(.semibold))
                                    .rotationEffect(.degrees(collapsed ? 0 : 90))
                                Image(systemName: "folder")
                                Text(bucket.group.name)
                                if collapsed && openCount > 0 {
                                    Text("\(openCount)")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.tertiary)
                                }
                            }
                            .foregroundStyle(.secondary)
                            .frame(minHeight: 28)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        Spacer()

                        Menu {
                            if index > 0 {
                                Button("上移分组", systemImage: "arrow.up") {
                                    onMoveGroup(bucket.group.id, -1)
                                }
                            }
                            if index < groupBuckets.count - 1 {
                                Button("下移分组", systemImage: "arrow.down") {
                                    onMoveGroup(bucket.group.id, 1)
                                }
                            }
                            if groupBuckets.count > 1 {
                                Button("调整分组顺序…", systemImage: "arrow.up.arrow.down") {
                                    reorderDraftGroups = groupBuckets.map(\.group)
                                    isReorderingGroups = true
                                }
                            }
                            if groupBuckets.count > 1 {
                                Divider()
                            }
                            Button("重命名分组", systemImage: "pencil") {
                                renamingGroup = bucket.group
                                renameGroupText = bucket.group.name
                            }
                            Button("解散分组", systemImage: "folder.badge.minus", role: .destructive) {
                                onUngroup(bucket.group.id)
                            }
                        } label: {
                            Image(systemName: "ellipsis.circle")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                                .frame(minWidth: 32, minHeight: 32)
                                .contentShape(Rectangle())
                        }
                    }
                    .textCase(nil)
                    .draggable("group:\(bucket.group.id)")
                    .dropDestination(for: String.self) { items, _ in
                        handleOverviewDrop(items: items, ontoGroup: bucket, allBuckets: groupBuckets)
                    }
                }
            }

            if snapshot.lists.isEmpty {
                Section("清单") {
                    Button {
                        newListTitle = ""
                        newListGroupId = nil
                        isCreatingList = true
                    } label: {
                        Label("新建第一个清单", systemImage: "plus.circle")
                    }
                }
            } else if !ungroupedLists.isEmpty {
                Section("清单") {
                    ForEach(ungroupedLists) { list in
                        customListRow(list, activeTasks: activeTasks)
                    }
                }
            }

            Section {
                if authSnapshot.status != .authenticated {
                    Text("登录后可创建共享项目清单并发送邀请链接，让不会用 GitHub Issue 的伙伴也能一起协作待办。")
                        .font(.caption)
                        .foregroundStyle(.secondary)

                    Button {
                        onOpenAccountSheet()
                    } label: {
                        Label("登录账号以开启", systemImage: "person.crop.circle")
                    }

                    Button {
                        onOpenSharedHelp()
                    } label: {
                        Label("查看共享使用指南", systemImage: "questionmark.circle")
                    }
                } else {
                    if sharedStore.lists.isEmpty {
                        if sharedStore.isLoadingInventory {
                            HStack(spacing: 10) {
                                ProgressView().controlSize(.small)
                                Text("正在加载共享清单…")
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                            }
                        } else {
                            Text("创建后可在右上角生成邀请链接，朋友或客户打开即可共同记录与完成。")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    } else {
                        ForEach(sharedStore.lists) { sharedList in
                            sharedListRow(sharedList)
                        }
                    }

                    Button {
                        onOpenCreateSharedList()
                    } label: {
                        Label("新建共享清单", systemImage: "person.2.badge.plus")
                    }

                    Button {
                        onOpenJoinSharedList()
                    } label: {
                        Label("通过链接加入", systemImage: "link.badge.plus")
                    }

                    Button {
                        onOpenSharedHelp()
                    } label: {
                        Label("如何共享与权限说明", systemImage: "questionmark.circle")
                            .foregroundStyle(.secondary)
                    }
                }
            } header: {
                HStack {
                    Text("共享项目清单")
                    Spacer()
                    if sharedStore.isLoadingInventory {
                        ProgressView().controlSize(.small)
                    } else {
                        Button {
                            onOpenSharedHelp()
                        } label: {
                            Image(systemName: "questionmark.circle")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("共享清单使用说明")
                    }
                }
            }
        }
    }

    private var accountSummaryRow: some View {
        Button(action: onOpenAccountSheet) {
            HStack(spacing: 12) {
                AccountAvatarView(
                    authSnapshot: authSnapshot,
                    tint: accountIconColor,
                    fallbackIcon: accountIconName,
                    size: 38
                )
                VStack(alignment: .leading, spacing: 2) {
                    Text(accountTitle)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Text(accountSubtitle)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer()
                if syncState.isSyncing {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .foregroundStyle(.primary)
    }

    private var accountIconName: String {
        switch authSnapshot.status {
        case .authenticated: return "checkmark.icloud.fill"
        case .reauthRequired: return "exclamationmark.icloud.fill"
        case .guest: return "person.crop.circle"
        }
    }

    private var accountIconColor: Color {
        switch authSnapshot.status {
        case .authenticated: return TodoColors.accent
        case .reauthRequired: return TodoColors.overdueRed
        case .guest: return .secondary
        }
    }

    private var accountTitle: String {
        switch authSnapshot.status {
        case .authenticated:
            if let name = authSnapshot.displayName, !name.isEmpty {
                return name
            }
            return "云乐坊账号已连接"
        case .reauthRequired:
            if let name = authSnapshot.displayName, !name.isEmpty {
                return "\(name)（需重新授权）"
            }
            return "需要重新授权"
        case .guest:
            return "本地离线模式"
        }
    }

    private var accountSubtitle: String {
        switch authSnapshot.status {
        case .authenticated:
            let identityLabel = (authSnapshot.displayName?.isEmpty == false)
                ? "已启用多端增量同步"
                : "已启用多端增量同步 · \(authSnapshot.uid ?? "")"
            if snapshot.pendingMutationCount > 0 {
                return "待同步变更 \(snapshot.pendingMutationCount) 项"
            }
            if authSnapshot.needsProfileScopeUpgrade {
                return "点击升级授权，同步昵称与头像"
            }
            return identityLabel
        case .reauthRequired:
            return authSnapshot.errorMessage ?? "点击重新登录恢复同步"
        case .guest:
            return "点击登录云乐坊账号，开启跨端同步"
        }
    }

    @ViewBuilder
    private func smartViewRow(
        filter: TodoFilter,
        title: String,
        systemImage: String,
        tint: Color,
        count: Int
    ) -> some View {
        let content = HStack(spacing: 12) {
            Image(systemName: systemImage)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 28, height: 28)
                .background(tint, in: RoundedRectangle(cornerRadius: 7, style: .continuous))

            Text(title)
                .foregroundStyle(.primary)

            Spacer()

            if count > 0 {
                Text("\(count)")
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(count > 0 ? "\(title)，\(count) 项待办" : title)

        let route = WorkspaceRoute.personal(filter)
        if isSidebarMode {
            content
                .tag(route)
        } else {
            NavigationLink(value: route) {
                content
            }
        }
    }

    private func sharedListRow(_ list: SharedListSummary) -> some View {
        let route = WorkspaceRoute.shared(list.id)
        let content = HStack(spacing: 12) {
            Image(systemName: "person.2.fill")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(TodoColors.inboxTeal)
                .frame(width: 28, height: 28)
                .background(TodoColors.inboxTeal.opacity(0.14), in: RoundedRectangle(cornerRadius: 7, style: .continuous))

            VStack(alignment: .leading, spacing: 2) {
                Text(list.title)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Text("\(list.memberCount) 人 · \(list.role == .owner ? "拥有者" : "协作者")")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            Spacer()

            if !list.membersPreview.isEmpty {
                HStack(spacing: -6) {
                    ForEach(Array(list.membersPreview.prefix(3))) { member in
                        SharedMemberAvatarCircle(
                            displayName: member.displayName ?? String(member.uid.prefix(8)),
                            uid: member.uid,
                            avatarUrl: member.avatarUrl,
                            size: 20
                        )
                        .overlay(
                            Circle()
                                .stroke(Color(uiColor: .secondarySystemGroupedBackground), lineWidth: 1.5)
                        )
                    }
                }
            }

            if list.activeTaskCount > 0 {
                Text("\(list.activeTaskCount)")
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(list.title)，\(list.memberCount) 人协作，\(list.activeTaskCount) 项待办")

        return Group {
            if isSidebarMode {
                content
                    .tag(route)
            } else {
                NavigationLink(value: route) {
                    content
                }
            }
        }
        .draggable("list:\(list.id)")
    }

    private var copyToSharedMenuLabel: String {
        switch authSnapshot.status {
        case .authenticated: "复制为共享清单"
        case .reauthRequired: "重新授权后可复制"
        case .guest: "登录后可复制为共享清单"
        }
    }

    private func customListRow(_ list: TodoListItem, activeTasks: [TodoTaskItem]) -> some View {
        let filter = TodoFilter.customList(list.id)
        let count = activeTasks.filter { $0.value.listId == list.id }.count

        let content = HStack(spacing: 12) {
            Image(systemName: "list.bullet")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(TodoColors.accent)
                .frame(width: 28, height: 28)
                .background(TodoColors.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 7, style: .continuous))

            Text(list.value.title)
                .foregroundStyle(.primary)
                .lineLimit(1)

            Spacer()

            if count > 0 {
                Text("\(count)")
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(count > 0 ? "\(list.value.title)，\(count) 项待办" : list.value.title)

        let route = WorkspaceRoute.personal(filter)
        return Group {
            if isSidebarMode {
                content
                    .tag(route)
            } else {
                NavigationLink(value: route) {
                    content
                }
            }
        }
        .draggable("list:\(list.id)")
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button {
                deletingList = list
            } label: {
                Label("删除", systemImage: "trash")
            }
            .tint(.red)
            Button {
                newGroupNameText = ""
                groupingList = list
            } label: {
                Label("移动分组", systemImage: "folder")
            }
            .tint(TodoColors.plannedPurple)
        }
        .contextMenu {
            Button("重命名", systemImage: "pencil") {
                renamingList = list
                renameListText = list.value.title
            }
            Button("移动分组", systemImage: "folder") {
                newGroupNameText = ""
                groupingList = list
            }
            Button(copyToSharedMenuLabel, systemImage: "person.2") {
                onCopyListToShared(list.id)
            }
            Divider()
            Button("删除清单", systemImage: "trash", role: .destructive) {
                deletingList = list
            }
        }
    }

    private func handleOverviewDrop(
        items: [String],
        ontoGroup targetBucket: TodoListGroupBucket,
        allBuckets: [TodoListGroupBucket]
    ) -> Bool {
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
            onReorderGroups(reordered)
            return true
        }
        if payload.hasPrefix("list:") {
            let listId = String(payload.dropFirst("list:".count))
            onAssignListGroup(listId, targetBucket.group)
            return true
        }
        return false
    }
}
