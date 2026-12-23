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
    let onDeleteList: (_ listId: String, _ deleteTasks: Bool, _ expectedUid: String) -> Void
    let onRenameGroup: (_ groupId: String, _ newName: String) -> Void
    let onUngroup: (_ groupId: String) -> Void
    let onToggleGroupCollapsed: (_ groupId: String) -> Void
    let onMoveGroup: (_ groupId: String, _ direction: Int) -> Void
    let onReorderGroups: (_ orderedIds: [String]) -> Void
    let onOpenAccountSheet: () -> Void
    let onOpenQuickAdd: () -> Void
    let onOpenSmartAdd: () -> Void
    let onToggleComplete: (TodoTaskItem) -> Void
    let onToggleImportant: (TodoTaskItem) -> Void
    let onSelectTask: (TodoTaskItem) -> Void
    @AppStorage(MyDayDisplayStrategyStorageKeys.preferenceKey, store: TodoConfig.sharedDefaults)
    private var myDayStrategyRaw: String = MyDayDisplayStrategy.includeOverdue.rawValue

    private var myDayStrategy: MyDayDisplayStrategy {
        MyDayDisplayStrategy.fromRaw(myDayStrategyRaw)
    }

    @State private var searchText: String = ""
    @State private var isSearchPresented = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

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
    @State private var deletingListOriginUid: String?

    @State private var renamingGroup: TodoListGroupRef?
    @State private var renameGroupText: String = ""

    @FocusState private var isNewListTitleFocused: Bool
    @FocusState private var isNewGroupNameFocused: Bool

    @AppStorage("yunle.todo.ios.sharedSectionCollapsed")
    private var isSharedSectionCollapsed: Bool = false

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
        .listSectionSpacing(14)
        .contentMargins(.top, 6, for: .scrollContent)
        .scrollDismissesKeyboard(.interactively)
        .overviewTopScrollEdgeEffect(enabled: !isSidebarMode)
        .searchable(
            text: $searchText,
            isPresented: $isSearchPresented,
            placement: isSidebarMode ? .automatic : .navigationBarDrawer(displayMode: .always),
            prompt: "搜索待办、备注、标签或子步骤"
        )
        .navigationTitle("云待办")
        .toolbarTitleDisplayMode(isSidebarMode ? .automatic : .inlineLarge)
        .toolbar {
            accountToolbarItem

            if !isSearchPresented {
                ToolbarItemGroup(placement: .bottomBar) {
                    Button("快速添加待办", systemImage: "plus", action: onOpenQuickAdd)
                        .labelStyle(.iconOnly)
                        .fontWeight(.semibold)

                    Spacer()

                    Button(action: onOpenSmartAdd) {
                        ViewThatFits(in: .horizontal) {
                            if !dynamicTypeSize.isAccessibilitySize {
                                Label("智能添加", systemImage: "sparkles")
                                    .labelStyle(.titleAndIcon)
                                    .fixedSize()
                            }
                            Image(systemName: "sparkles")
                        }
                    }
                    .accessibilityLabel("智能添加")
                    .accessibilityIdentifier("overview.smartAdd")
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
        .onChange(of: snapshot.activeUid) { _, _ in
            deletingList = nil
            deletingListOriginUid = nil
        }
        .alert(
            "删除清单「\(deletingList?.value.title ?? "")」？",
            isPresented: Binding(
                get: { deletingList != nil },
                set: {
                    if !$0 {
                        deletingList = nil
                        deletingListOriginUid = nil
                    }
                }
            )
        ) {
            let memberCount = deletingList.map { target in
                snapshot.tasks.filter { $0.value.listId == target.id }.count
            } ?? 0
            Button(memberCount > 0 ? "仅删除清单（待办移至收集箱）" : "确认删除", role: memberCount > 0 ? nil : .destructive) {
                if let list = deletingList, let originUid = deletingListOriginUid, originUid == snapshot.activeUid {
                    onDeleteList(list.id, false, originUid)
                }
                deletingList = nil
                deletingListOriginUid = nil
            }
            .accessibilityIdentifier("ios_delete_list_move_confirm")
            if memberCount > 0 {
                Button("同时删除清单与待办（\(memberCount) 条）", role: .destructive) {
                    if let list = deletingList, let originUid = deletingListOriginUid, originUid == snapshot.activeUid {
                        onDeleteList(list.id, true, originUid)
                    }
                    deletingList = nil
                    deletingListOriginUid = nil
                }
                .accessibilityIdentifier("ios_delete_list_purge_confirm")
            }
            Button("取消", role: .cancel) {
                deletingList = nil
                deletingListOriginUid = nil
            }
        } message: {
            let memberCount = deletingList.map { target in
                snapshot.tasks.filter { $0.value.listId == target.id }.count
            } ?? 0
            Text(
                memberCount > 0
                    ? "该清单下共有 \(memberCount) 条待办（含已完成），请选择处理方式。同时删除将同步到云端且无法恢复。"
                    : "删除操作会同步到云端，确认后无法恢复该清单。"
            )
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

    private func presentNewList(groupId: String? = nil) {
        newListTitle = ""
        newListGroupId = groupId
        isCreatingList = true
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
            let hasSharedLists = authSnapshot.status == .authenticated && !sharedStore.lists.isEmpty

            if authSnapshot.status == .reauthRequired {
                Section {
                    reauthBannerRow
                }
            }

            if isSidebarMode {
                Section("智能视图") {
                    smartViewRow(
                        filter: .today,
                        title: "我的一天",
                        systemImage: "sun.max.fill",
                        tint: TodoColors.accent,
                        count: activeTasks.filter { $0.value.matchesMyDayStrategy(myDayStrategy, today: today) }.count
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
            } else {
                Section {
                    smartViewsGridSection(today: today, activeTasks: activeTasks)
                        .listRowInsets(EdgeInsets(top: 2, leading: 0, bottom: 2, trailing: 0))
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                }
            }

            if hasSharedLists {
                sharedListsSection(hasSharedLists: true)
            }

            personalListsSection(
                activeTasks: activeTasks,
                groupBuckets: groupBuckets,
                ungroupedLists: ungroupedLists
            )

            if !hasSharedLists {
                sharedListsSection(hasSharedLists: false)
            }
        }
    }

    @ToolbarContentBuilder
    private var accountToolbarItem: some ToolbarContent {
        if #available(iOS 26.0, *) {
            ToolbarItem(placement: .topBarTrailing) {
                accountToolbarButton
            }
            .sharedBackgroundVisibility(.hidden)
        } else {
            ToolbarItem(placement: .topBarTrailing) {
                accountToolbarButton
            }
        }
    }

    private var accountToolbarButton: some View {
        Button(action: onOpenAccountSheet) {
            accountToolbarAvatar
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(accountTitle)，\(accountSubtitle)")
        .accessibilityHint("打开账号与同步设置")
    }

    private var accountToolbarAvatar: some View {
        ZStack(alignment: .bottomTrailing) {
            AccountAvatarView(
                authSnapshot: authSnapshot,
                tint: accountIconColor,
                fallbackIcon: accountIconName,
                size: 32
            )
            if let badgeColor = toolbarAccountStatusBadgeColor {
                Circle()
                    .fill(badgeColor)
                    .frame(width: 9, height: 9)
                    .overlay(
                        Circle()
                            .stroke(Color(uiColor: .systemGroupedBackground), lineWidth: 1.5)
                    )
                    .offset(x: 1, y: 1)
            }
        }
        .frame(width: 34, height: 34)
        .contentShape(Circle())
    }

    private var toolbarAccountStatusBadgeColor: Color? {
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

    private var reauthBannerRow: some View {
        Button(action: onOpenAccountSheet) {
            HStack(spacing: 10) {
                Image(systemName: "exclamationmark.icloud.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(TodoColors.overdueRed)
                Text("登录已过期，点击重新授权恢复同步")
                    .font(.subheadline)
                    .foregroundStyle(TodoColors.overdueRed)
                    .lineLimit(1)
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.tertiary)
            }
            .contentShape(Rectangle())
        }
        .foregroundStyle(.primary)
        .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
    }

    private func smartViewsGridSection(today: Date, activeTasks: [TodoTaskItem]) -> some View {
        let todayCount = activeTasks.filter { $0.value.matchesMyDayStrategy(myDayStrategy, today: today) }.count
        let importantCount = activeTasks.filter(\.value.isImportant).count
        let plannedCount = activeTasks.filter { $0.value.dueDateKey != nil }.count
        let allCount = activeTasks.count
        let inboxCount = activeTasks.filter { $0.value.listId == nil }.count

        return VStack(spacing: 10) {
            LazyVGrid(
                columns: [
                    GridItem(.flexible(), spacing: 10),
                    GridItem(.flexible(), spacing: 10),
                ],
                spacing: 10
            ) {
                smartGridTile(
                    filter: .today,
                    title: "我的一天",
                    systemImage: "sun.max.fill",
                    tint: TodoColors.accent,
                    count: todayCount
                )
                smartGridTile(
                    filter: .important,
                    title: "重要",
                    systemImage: "star.fill",
                    tint: TodoColors.importantAmber,
                    count: importantCount
                )
                smartGridTile(
                    filter: .planned,
                    title: "已计划",
                    systemImage: "calendar",
                    tint: TodoColors.plannedPurple,
                    count: plannedCount
                )
                smartGridTile(
                    filter: .all,
                    title: "全部",
                    systemImage: "checklist",
                    tint: TodoColors.todayGreen,
                    count: allCount
                )
            }

            inboxOverviewCard(count: inboxCount)
        }
    }

    private func smartGridTile(
        filter: TodoFilter,
        title: String,
        systemImage: String,
        tint: Color,
        count: Int
    ) -> some View {
        Button {
            onSelectRoute(.personal(filter))
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .center) {
                    Image(systemName: systemImage)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(width: 28, height: 28)
                        .background(tint, in: Circle())

                    Spacer()

                    Text("\(count)")
                        .font(.title3.weight(.bold).monospacedDigit())
                        .foregroundStyle(count > 0 ? Color.primary : Color.secondary.opacity(0.6))
                }

                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                Color(uiColor: .secondarySystemGroupedBackground),
                in: RoundedRectangle(cornerRadius: 14, style: .continuous)
            )
            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(SmartTileButtonStyle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(count > 0 ? "\(title)，\(count) 项待办" : title)
    }

    private func inboxOverviewCard(count: Int) -> some View {
        Button {
            onSelectRoute(.personal(.inbox))
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "tray.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 28, height: 28)
                    .background(TodoColors.inboxTeal, in: Circle())

                Text("收集箱")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(.primary)

                Spacer()

                if count > 0 {
                    Text("\(count)")
                        .font(.subheadline.weight(.semibold).monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .frame(maxWidth: .infinity)
            .background(
                Color(uiColor: .secondarySystemGroupedBackground),
                in: RoundedRectangle(cornerRadius: 14, style: .continuous)
            )
            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(SmartTileButtonStyle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(count > 0 ? "收集箱，\(count) 项待办" : "收集箱")
    }

    @ViewBuilder
    private func personalListsSection(
        activeTasks: [TodoTaskItem],
        groupBuckets: [TodoListGroupBucket],
        ungroupedLists: [TodoListItem]
    ) -> some View {
        Section {
            if snapshot.lists.isEmpty {
                Button {
                    presentNewList()
                } label: {
                    Label("新建第一个清单", systemImage: "plus.circle")
                        .font(.body)
                }
                .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
            } else {
                ForEach(Array(groupBuckets.enumerated()), id: \.element.group.id) { index, bucket in
                    groupHeaderRow(
                        bucket: bucket,
                        index: index,
                        allBuckets: groupBuckets,
                        activeTasks: activeTasks
                    )
                    if !bucket.isCollapsed {
                        ForEach(bucket.lists) { list in
                            customListRow(list, activeTasks: activeTasks, indented: true)
                        }
                    }
                }

                ForEach(ungroupedLists) { list in
                    customListRow(list, activeTasks: activeTasks, indented: false)
                }
            }
        } header: {
            HStack(spacing: 6) {
                Text("我的清单")
                if !snapshot.lists.isEmpty {
                    Text("\(snapshot.lists.count)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.tertiary)
                }
                Spacer()
                if !snapshot.lists.isEmpty {
                    Button {
                        presentNewList()
                    } label: {
                        Image(systemName: "plus.circle")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .frame(width: 28, height: 24)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                    .tint(.secondary)
                    .accessibilityLabel("添加清单")
                }
            }
            .textCase(nil)
        }
    }

    @ViewBuilder
    private func groupHeaderRow(
        bucket: TodoListGroupBucket,
        index: Int,
        allBuckets: [TodoListGroupBucket],
        activeTasks: [TodoTaskItem]
    ) -> some View {
        let collapsed = bucket.isCollapsed
        let openCount = collapsed ? bucket.openTaskCount(activeTasks: activeTasks) : 0

        HStack(spacing: 10) {
            Button {
                withAnimation(.easeInOut(duration: 0.18)) {
                    onToggleGroupCollapsed(bucket.group.id)
                }
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(collapsed ? 0 : 90))
                        .frame(width: 12)
                    Image(systemName: "folder")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(.secondary)
                    Text(bucket.group.name)
                        .font(.body.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Spacer()
                    if collapsed && openCount > 0 {
                        Text("\(openCount)")
                            .font(.subheadline.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Menu {
                Button("在此分组新建清单", systemImage: "plus") {
                    presentNewList(groupId: bucket.group.id)
                }
                Divider()
                if index > 0 {
                    Button("上移分组", systemImage: "arrow.up") {
                        onMoveGroup(bucket.group.id, -1)
                    }
                }
                if index < allBuckets.count - 1 {
                    Button("下移分组", systemImage: "arrow.down") {
                        onMoveGroup(bucket.group.id, 1)
                    }
                }
                if allBuckets.count > 1 {
                    Button("调整分组顺序…", systemImage: "arrow.up.arrow.down") {
                        reorderDraftGroups = allBuckets.map(\.group)
                        isReorderingGroups = true
                    }
                }
                if allBuckets.count > 1 {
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
                Image(systemName: "ellipsis")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .tint(.secondary)
            .accessibilityLabel("\(bucket.group.name) 分组操作")
        }
        .listRowInsets(EdgeInsets(top: 9, leading: 16, bottom: 9, trailing: 12))
        .draggable("group:\(bucket.group.id)")
        .dropDestination(for: String.self) { items, _ in
            handleOverviewDrop(items: items, ontoGroup: bucket, allBuckets: allBuckets)
        }
    }

    @ViewBuilder
    private func sharedListsSection(hasSharedLists: Bool) -> some View {
        Section {
            if hasSharedLists {
                if !isSharedSectionCollapsed {
                    ForEach(sharedStore.lists) { sharedList in
                        sharedListRow(sharedList)
                    }
                }
            } else if authSnapshot.status != .authenticated {
                Button(action: onOpenAccountSheet) {
                    HStack(spacing: 12) {
                        Image(systemName: "person.2")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(TodoColors.inboxTeal)
                            .frame(width: 28, height: 28)
                            .background(TodoColors.inboxTeal.opacity(0.14), in: RoundedRectangle(cornerRadius: 7, style: .continuous))

                        VStack(alignment: .leading, spacing: 2) {
                            Text("开启共享项目清单")
                                .font(.body.weight(.medium))
                                .foregroundStyle(.primary)
                            Text("登录后可创建或通过链接加入协作")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }

                        Spacer()

                        Text("登录")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(TodoColors.accent)
                    }
                    .contentShape(Rectangle())
                }
                .foregroundStyle(.primary)
                .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
            } else if sharedStore.isLoadingInventory {
                HStack(spacing: 10) {
                    ProgressView().controlSize(.small)
                    Text("正在加载共享清单…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
            } else {
                HStack(spacing: 12) {
                    Button {
                        onOpenCreateSharedList()
                    } label: {
                        Label("新建共享清单", systemImage: "person.2.badge.plus")
                            .font(.subheadline)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)

                    Divider()
                        .frame(height: 18)

                    Button {
                        onOpenJoinSharedList()
                    } label: {
                        Label("链接加入", systemImage: "link.badge.plus")
                            .font(.subheadline)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                }
                .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
            }
        } header: {
            HStack(spacing: 8) {
                if hasSharedLists {
                    Button {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            isSharedSectionCollapsed.toggle()
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.tertiary)
                                .rotationEffect(.degrees(isSharedSectionCollapsed ? 0 : 90))
                            Text("共享项目清单")
                            if isSharedSectionCollapsed {
                                Text("\(sharedStore.lists.count)")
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

                if sharedStore.isLoadingInventory {
                    ProgressView().controlSize(.small)
                }

                if hasSharedLists {
                    Menu {
                        Button("新建共享清单", systemImage: "person.2.badge.plus") {
                            onOpenCreateSharedList()
                        }
                        Button("通过链接加入", systemImage: "link.badge.plus") {
                            onOpenJoinSharedList()
                        }
                        Divider()
                        Button("如何共享与权限说明", systemImage: "questionmark.circle") {
                            onOpenSharedHelp()
                        }
                    } label: {
                        Image(systemName: "plus.circle")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .frame(width: 28, height: 24)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                    .tint(.secondary)
                    .accessibilityLabel("共享清单操作")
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
            .textCase(nil)
        }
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
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 26, height: 26)
                .background(tint, in: RoundedRectangle(cornerRadius: 7, style: .continuous))

            Text(title)
                .font(.body)
                .foregroundStyle(.primary)

            Spacer()

            if count > 0 {
                Text("\(count)")
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(count > 0 ? "\(title)，\(count) 项待办" : title)

        let route = WorkspaceRoute.personal(filter)
        Group {
            if isSidebarMode {
                content
                    .tag(route)
            } else {
                Button {
                    onSelectRoute(route)
                } label: {
                    content
                }
                .foregroundStyle(.primary)
            }
        }
        .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 8, trailing: 16))
    }

    private func sharedListRow(_ list: SharedListSummary) -> some View {
        let route = WorkspaceRoute.shared(list.id)
        let content = HStack(spacing: 12) {
            Image(systemName: "person.2.fill")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(TodoColors.inboxTeal)
                .frame(width: 28, height: 28)
                .background(TodoColors.inboxTeal.opacity(0.14), in: RoundedRectangle(cornerRadius: 7, style: .continuous))

            VStack(alignment: .leading, spacing: 2) {
                Text(list.title)
                    .font(.body)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Text("\(list.memberCount) 人 · \(list.role == .owner ? "拥有者" : "协作者")")
                    .font(.caption)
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
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(list.title)，\(list.memberCount) 人协作，\(list.activeTaskCount) 项待办")

        return Group {
            if isSidebarMode {
                content
                    .tag(route)
            } else {
                Button {
                    onSelectRoute(route)
                } label: {
                    content
                }
                .foregroundStyle(.primary)
            }
        }
        .listRowInsets(EdgeInsets(top: 9, leading: 16, bottom: 9, trailing: 16))
        .draggable("list:\(list.id)")
    }

    private var copyToSharedMenuLabel: String {
        switch authSnapshot.status {
        case .authenticated: "复制为共享清单"
        case .reauthRequired: "重新授权后可复制"
        case .guest: "登录后可复制为共享清单"
        }
    }

    private func customListRow(_ list: TodoListItem, activeTasks: [TodoTaskItem], indented: Bool) -> some View {
        let filter = TodoFilter.customList(list.id)
        let count = activeTasks.filter { $0.value.listId == list.id }.count

        let content = HStack(spacing: 12) {
            Image(systemName: "list.bullet")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(TodoColors.accent)
                .frame(width: 28, height: 28)
                .background(TodoColors.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 7, style: .continuous))

            Text(list.value.title)
                .font(.body)
                .foregroundStyle(.primary)
                .lineLimit(1)

            Spacer()

            if count > 0 {
                Text("\(count)")
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.leading, indented ? 18 : 0)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(count > 0 ? "\(list.value.title)，\(count) 项待办" : list.value.title)

        let route = WorkspaceRoute.personal(filter)
        return Group {
            if isSidebarMode {
                content
                    .tag(route)
            } else {
                Button {
                    onSelectRoute(route)
                } label: {
                    content
                }
                .foregroundStyle(.primary)
            }
        }
        .listRowInsets(EdgeInsets(top: 9, leading: 16, bottom: 9, trailing: 16))
        .draggable("list:\(list.id)")
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button {
                deletingList = list
                deletingListOriginUid = snapshot.activeUid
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
                deletingListOriginUid = snapshot.activeUid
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

private struct SmartTileButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.97 : 1.0)
            .opacity(configuration.isPressed ? 0.88 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private extension View {
    @ViewBuilder
    func overviewTopScrollEdgeEffect(enabled: Bool) -> some View {
        if enabled {
            if #available(iOS 26.0, *) {
                self.scrollEdgeEffectStyle(.soft, for: .top)
            } else {
                self
            }
        } else {
            self
        }
    }
}
