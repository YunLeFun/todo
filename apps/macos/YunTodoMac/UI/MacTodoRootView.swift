import SwiftUI

struct MacTodoRootView: View {
    @Bindable var container: TodoAppContainer

    @State private var activeRoute: WorkspaceRoute
    @State private var columns: NavigationSplitViewVisibility = .all
    @State private var pendingStartupSharedListId: String?
    @State private var suppressNextRouteSaveKey: String? = nil

    init(container: TodoAppContainer) {
        self.container = container
        let uid = container.repository.activeUid
        let initial = StartupViewPreferences.resolve(
            option: StartupViewPreferences.option(),
            lastViewKey: StartupViewPreferences.loadLastViewKey(uid: uid),
            validListIds: Set(container.repository.snapshot.lists.map(\.id)),
            isAuthenticated: container.authSnapshot.status == .authenticated,
            supportsOverview: false
        )
        _activeRoute = State(initialValue: .personal(initial.filter))
        _pendingStartupSharedListId = State(initialValue: initial.pendingSharedListId)
    }
    @FocusState private var isSearchFocused: Bool
    @State private var searchText: String = ""
    @State private var selection: MacTodoSelection?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isInspectorPresented: Bool = true
    @State private var quickAddFocusTrigger: Int = 0

    @State private var undoPayload: UndoBannerPayload?
    @State private var undoDismissTask: Task<Void, Never>?
    @State private var smartAddToast: SmartAddSavedNotice?
    @State private var smartAddToastDismissTask: Task<Void, Never>?

    @State private var isCreateListPresented: Bool = false
    @State private var newListTitle: String = ""
    @State private var newListTargetGroup: TodoListGroupRef?
    @State private var renamingList: TodoListItem?
    @State private var renameListTitle: String = ""
    @State private var deletingList: TodoListItem?
    @State private var deletingListOriginUid: String?
    @State private var assigningNewGroupList: TodoListItem?
    @State private var newGroupNameText: String = ""
    @State private var renamingGroup: TodoListGroupRef?
    @State private var renameGroupTitle: String = ""
    @State private var ungroupingGroup: TodoListGroupRef?
    @State private var isReorderGroupsPresented: Bool = false
    @State private var reorderDraftGroups: [TodoListGroupRef] = []

    @State private var createSharedRequest: CreateSharedListRequest?
    @State private var isJoinSharedSheetPresented: Bool = false
    @State private var joinSharedInitialInput: String = ""

    @State private var smartAddOpen = false

    var body: some View {
        workspace
            .toolbar {
                ToolbarItem {
                    Button("智能添加", systemImage: "sparkles") { smartAddOpen = true }
                        .help("智能添加（⌘⇧K）")
                        .keyboardShortcut("k", modifiers: [.command, .shift])
                }
            }
            .sheet(isPresented: $smartAddOpen) {
                SmartAddView(container: container, text: "", origin: activeRoute) { smartAddOpen = false }
                    .frame(minWidth: 480, idealWidth: 520, minHeight: 480, idealHeight: 560)
            }
    }

    private var workspaceLayout: some View {
        let repo = container.repository
        let snapshot = repo.snapshot

        return NavigationSplitView(columnVisibility: $columns) {
            MacTodoSidebarView(
                container: container,
                activeRoute: $activeRoute,
                searchText: $searchText,
                isSearchFocused: $isSearchFocused,
                onCreateList: { targetGroup in
                    newListTitle = ""
                    newListTargetGroup = targetGroup
                    isCreateListPresented = true
                },
                onRenameList: { list in
                    renamingList = list
                    renameListTitle = list.value.title
                },
                onDeleteList: { list in
                    deletingList = list
                    deletingListOriginUid = snapshot.activeUid
                },
                onCopyListToShared: { list in
                    guard let uid = container.authSnapshot.uid, !uid.isEmpty else { return }
                    createSharedRequest = CreateSharedListRequest(
                        sourceListId: list.id,
                        origin: .quickCopy,
                        uid: uid,
                        sessionId: container.authSnapshot.sessionId
                    )
                },
                onRequestNewGroupForList: { list in
                    assigningNewGroupList = list
                    newGroupNameText = ""
                },
                onRenameGroup: { group in
                    renamingGroup = group
                    renameGroupTitle = group.name
                },
                onUngroup: { group in
                    ungroupingGroup = group
                },
                onOpenReorderGroups: { buckets in
                    reorderDraftGroups = buckets.map(\.group)
                    isReorderGroupsPresented = true
                },
                onCreateSharedList: {
                    guard let uid = container.authSnapshot.uid, !uid.isEmpty else { return }
                    createSharedRequest = CreateSharedListRequest(
                        sourceListId: nil,
                        origin: .new,
                        uid: uid,
                        sessionId: container.authSnapshot.sessionId
                    )
                },
                onJoinSharedList: {
                    joinSharedInitialInput = ""
                    isJoinSharedSheetPresented = true
                },
                onUndoPayload: { payload in
                    showUndoBanner(payload)
                }
            )
            .navigationSplitViewColumnWidth(min: 220, ideal: 250, max: 320)
        } detail: {
            detailColumn(snapshot: snapshot)
        }
        .inspector(isPresented: $isInspectorPresented) {
            inspectorColumn(snapshot: snapshot)
                .inspectorColumnWidth(min: 280, ideal: 330, max: 420)
        }
        .overlay(alignment: .bottom) {
            if let undoPayload {
                HStack(spacing: 12) {
                    Text(undoPayload.message)
                        .font(.subheadline)
                    Button("撤销") {
                        performUndo(undoPayload)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    Button {
                        withAnimation { self.undoPayload = nil }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption)
                    }
                    .buttonStyle(.borderless)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .macGlassSurface(cornerRadius: 12)
                .padding(.bottom, 66)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            } else if let notice = smartAddToast {
                HStack(spacing: 10) {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(TodoColors.todayGreen)
                    Text("已添加 \(notice.count) 条待办")
                        .font(.subheadline)
                    Button {
                        smartAddToastDismissTask?.cancel()
                        withAnimation { smartAddToast = nil }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("关闭添加提示")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .macGlassSurface(cornerRadius: 12)
                .padding(.bottom, 66)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .focusedSceneValue(\.macFocusSearch) {
            columns = .all
            isSearchFocused = true
        }
        .focusedSceneValue(\.macFocusQuickAdd) {
            quickAddFocusTrigger += 1
        }
        .focusedSceneValue(\.macCreateNewList) {
            newListTitle = ""
            newListTargetGroup = nil
            isCreateListPresented = true
        }
        .focusedSceneValue(\.macSyncNow) {
            Task { await container.syncNow() }
        }
        .focusedSceneValue(\.macToggleInspector, toggleInspector)
        .focusedSceneValue(\.macJoinSharedList) {
            if container.authSnapshot.status == .authenticated {
                joinSharedInitialInput = ""
                isJoinSharedSheetPresented = true
            }
        }
        .focusedSceneValue(\.macSelectFilter) { filter in
            activeRoute = .personal(filter)
        }
    }

    private var workspaceWithDialogs: some View {
        let repo = container.repository
        let snapshot = repo.snapshot

        return workspaceLayout
        .alert("操作失败", isPresented: Binding(
            get: { repo.lastActionError != nil },
            set: { if !$0 { repo.clearActionError() } }
        )) {
            Button("确定", role: .cancel) { repo.clearActionError() }
        } message: {
            Text(repo.lastActionError ?? "")
        }
        .alert(
            "导入本机离线数据？",
            isPresented: Binding(
                get: { container.pendingGuestMigrationPrompt != nil },
                set: { if !$0 { container.dismissPendingGuestMigrationPrompt() } }
            )
        ) {
            Button("合并并同步") {
                TodoFeedbackEngine.shared.playLightTap()
                _ = container.confirmPendingGuestMigration()
            }
            Button("暂不导入", role: .cancel) {
                container.dismissPendingGuestMigrationPrompt()
            }
        } message: {
            Text(container.pendingGuestMigrationPrompt?.alertMessage ?? "")
        }
        .modifier(MacGroupModalsModifier(
            repo: repo,
            isCreateListPresented: $isCreateListPresented,
            newListTitle: $newListTitle,
            newListTargetGroup: $newListTargetGroup,
            activeRoute: $activeRoute,
            assigningNewGroupList: $assigningNewGroupList,
            newGroupNameText: $newGroupNameText,
            renamingGroup: $renamingGroup,
            renameGroupTitle: $renameGroupTitle,
            ungroupingGroup: $ungroupingGroup,
            isReorderGroupsPresented: $isReorderGroupsPresented,
            reorderDraftGroups: $reorderDraftGroups
        ))
        .alert("重命名清单", isPresented: Binding(
            get: { renamingList != nil },
            set: { if !$0 { renamingList = nil } }
        )) {
            TextField("新名称", text: $renameListTitle)
            Button("保存") {
                if let target = renamingList {
                    _ = repo.renameList(listId: target.id, title: renameListTitle)
                }
                renamingList = nil
            }
            Button("取消", role: .cancel) { renamingList = nil }
        }
        .onChange(of: snapshot.activeUid) { _, _ in
            deletingList = nil
            deletingListOriginUid = nil
            renamingList = nil
        }
        .confirmationDialog(
            "删除清单「\(deletingList?.value.title ?? "")」？",
            isPresented: Binding(
                get: { deletingList != nil },
                set: {
                    if !$0 {
                        deletingList = nil
                        deletingListOriginUid = nil
                    }
                }
            ),
            titleVisibility: .visible
        ) {
            let memberCount = deletingList.map { target in
                snapshot.tasks.filter { $0.value.listId == target.id }.count
            } ?? 0
            Button(memberCount > 0 ? "仅删除清单（待办移入收集箱）" : "确认删除", role: memberCount > 0 ? nil : .destructive) {
                let target = deletingList
                let originUid = deletingListOriginUid
                deletingList = nil
                deletingListOriginUid = nil
                if let target, let originUid, originUid == snapshot.activeUid {
                    Task {
                        let deleted = await repo.deleteListAsync(listId: target.id, deleteTasks: false, expectedUid: originUid)
                        if deleted, repo.activeUid == originUid, case let .personal(.customList(id)) = activeRoute, id == target.id {
                            activeRoute = .personal(.inbox)
                        }
                    }
                }
            }
            .accessibilityIdentifier("mac_delete_list_move_confirm")
            if memberCount > 0 {
                Button("同时删除清单与这 \(memberCount) 条待办", role: .destructive) {
                    let target = deletingList
                    let originUid = deletingListOriginUid
                    deletingList = nil
                    deletingListOriginUid = nil
                    if let target, let originUid, originUid == snapshot.activeUid {
                        Task {
                            let deleted = await repo.deleteListAsync(listId: target.id, deleteTasks: true, expectedUid: originUid)
                            if deleted, repo.activeUid == originUid, case let .personal(.customList(id)) = activeRoute, id == target.id {
                                activeRoute = .personal(.inbox)
                            }
                        }
                    }
                }
                .accessibilityIdentifier("mac_delete_list_purge_confirm")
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
        .sheet(item: $createSharedRequest) { req in
            MacCreateSharedListSheet(
                store: container.sharedListsStore,
                personalLists: snapshot.lists,
                personalTasks: snapshot.tasks,
                request: req,
                onCreated: { listId in
                    activeRoute = .shared(listId)
                }
            )
        }
        .sheet(isPresented: $isJoinSharedSheetPresented) {
            MacJoinSharedListSheet(
                store: container.sharedListsStore,
                initialInput: joinSharedInitialInput,
                onJoined: { listId in
                    activeRoute = .shared(listId)
                }
            )
        }
    }

    private var workspace: some View {
        let repo = container.repository
        let snapshot = repo.snapshot

        return workspaceWithDialogs
        .onChange(of: activeRoute) { _, route in
            if case .shared(let listId) = route,
               case .sharedTask(let selectedList, _) = selection, listId == selectedList {
                setInspectorPresented(true)
            } else {
                selection = nil
                setInspectorPresented(false)
            }
            let key = route.storageKey
            if suppressNextRouteSaveKey == key {
                suppressNextRouteSaveKey = nil
                return
            }
            suppressNextRouteSaveKey = nil
            pendingStartupSharedListId = nil
            StartupViewPreferences.saveLastViewKey(key, uid: container.repository.activeUid)
        }
        .onChange(of: selection) { _, next in
            setInspectorPresented(next != nil)
        }
        .alert("无法打开共享待办", isPresented: Binding(
            get: { container.sharedLinkError != nil },
            set: { if !$0 { container.sharedLinkError = nil } }
        )) {
            Button("确定", role: .cancel) { container.sharedLinkError = nil }
        } message: {
            Text(container.sharedLinkError ?? "")
        }
        .onChange(of: container.sharedListsStore.removedListNotice, initial: true) { _, notice in
            guard let notice else { return }
            container.sharedLinkError = notice
            container.sharedListsStore.clearRemovedListNotice()
        }
        .onChange(of: container.pendingSharedTaskLink, initial: true) { _, link in
            guard let link else { return }
            pendingStartupSharedListId = nil
            activeRoute = .shared(link.listId)
            selection = .sharedTask(listId: link.listId, taskId: link.taskId)
            setInspectorPresented(true)
            container.pendingSharedTaskLink = nil
        }
        .onChange(of: container.pendingDeepLinkTaskId, initial: true) { _, taskId in
            guard let taskId else { return }
            pendingStartupSharedListId = nil
            if let task = repo.getTask(taskId: taskId) {
                selection = .personalTask(task.id)
                setInspectorPresented(true)
            }
            container.pendingDeepLinkTaskId = nil
        }
        .onChange(of: container.requestedFilterKey, initial: true) { _, key in
            guard let key else { return }
            pendingStartupSharedListId = nil
            let validIds = Set(snapshot.lists.map(\.id))
            let filter = TodoFilter.from(storageKey: key, validListIds: validIds)
            activeRoute = .personal(filter)
            container.requestedFilterKey = nil
        }
        .onChange(of: container.pendingSharedInviteInput, initial: true) { _, inviteInput in
            guard let inviteInput else { return }
            pendingStartupSharedListId = nil
            joinSharedInitialInput = inviteInput
            isJoinSharedSheetPresented = true
            container.pendingSharedInviteInput = nil
        }
        .onChange(of: container.isQuickAddPresented, initial: true) { _, shouldFocus in
            if shouldFocus {
                quickAddFocusTrigger += 1
                container.isQuickAddPresented = false
            }
        }
        .onChange(of: snapshot.lists) { _, lists in
            if case let .personal(.customList(id)) = activeRoute,
               !lists.contains(where: { $0.id == id })
            {
                activeRoute = .personal(.all)
            }
        }
        .onChange(of: container.sharedListsStore.lists) { _, sharedLists in
            resolvePendingStartupSharedList()
            if case let .shared(listId) = activeRoute,
               !sharedLists.contains(where: { $0.id == listId }),
               !container.sharedListsStore.isLoadingInventory
            {
                activeRoute = .personal(.today)
            }
        }
        .onChange(of: container.sharedListsStore.isLoadingInventory) { _, _ in
            resolvePendingStartupSharedList()
        }
        .onChange(of: container.sharedListsStore.hasLoadedInventory, initial: true) { _, _ in
            resolvePendingStartupSharedList()
        }
        .onChange(of: container.authSnapshot.status) { _, status in
            if status != .authenticated {
                pendingStartupSharedListId = nil
            }
        }
        .onChange(of: snapshot.activeUid, initial: true) { _, uid in
            TagColorPreferences.shared.activate(uid)
        }
        .onChange(of: snapshot.activeUid) { _, newUid in
            searchText = ""
            undoDismissTask?.cancel()
            undoPayload = nil
            smartAddToastDismissTask?.cancel()
            smartAddToast = nil
            selection = nil
            createSharedRequest = nil
            applyStartupTarget(uid: newUid, lists: snapshot.lists)
        }
        .onChange(of: container.smartAddSavedNotice) { _, notice in
            guard let notice else { return }
            container.smartAddSavedNotice = nil
            guard notice.uid == repo.activeUid else { return }
            showSmartAddToast(notice)
        }
    }

    private func applyStartupTarget(uid: String, lists: [TodoListItem]) {
        let target = StartupViewPreferences.resolve(
            option: StartupViewPreferences.option(),
            lastViewKey: StartupViewPreferences.loadLastViewKey(uid: uid),
            validListIds: Set(lists.map(\.id)),
            isAuthenticated: container.authSnapshot.status == .authenticated,
            supportsOverview: false
        )
        let nextRoute: WorkspaceRoute = .personal(target.filter)
        suppressNextRouteSaveKey = (nextRoute != activeRoute) ? nextRoute.storageKey : nil
        pendingStartupSharedListId = target.pendingSharedListId
        activeRoute = nextRoute
    }

    private func resolvePendingStartupSharedList() {
        guard let targetId = pendingStartupSharedListId else { return }
        guard container.authSnapshot.status == .authenticated else {
            pendingStartupSharedListId = nil
            return
        }
        if container.sharedListsStore.lists.contains(where: { $0.id == targetId }) {
            pendingStartupSharedListId = nil
            let nextRoute: WorkspaceRoute = .shared(targetId)
            suppressNextRouteSaveKey = (nextRoute != activeRoute) ? nextRoute.storageKey : nil
            activeRoute = nextRoute
        } else if container.sharedListsStore.hasLoadedInventory && !container.sharedListsStore.isLoadingInventory {
            pendingStartupSharedListId = nil
        }
    }

    private func toggleInspector() {
        setInspectorPresented(!isInspectorPresented)
    }

    private func setInspectorPresented(_ presented: Bool) {
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.22)) {
            isInspectorPresented = presented
        }
    }

    @ViewBuilder
    private func detailColumn(snapshot: TodoUiSnapshot) -> some View {
        switch activeRoute {
        case .personal(let filter):
            MacTodoTaskListView(
                filter: filter,
                container: container,
                selection: $selection,
                searchText: $searchText,
                onToggleInspector: toggleInspector,
                quickAddFocusTrigger: quickAddFocusTrigger,
                onRenameList: { list in
                    renamingList = list
                    renameListTitle = list.value.title
                },
                onDeleteList: { list in
                    deletingList = list
                    deletingListOriginUid = snapshot.activeUid
                },
                onCopyListToShared: { list in
                    guard let uid = container.authSnapshot.uid, !uid.isEmpty else { return }
                    createSharedRequest = CreateSharedListRequest(
                        sourceListId: list.id,
                        origin: .quickCopy,
                        uid: uid,
                        sessionId: container.authSnapshot.sessionId
                    )
                },
                onUndoPayload: { payload in
                    showUndoBanner(payload)
                }
            )
        case .shared(let listId):
            MacSharedListView(
                container: container,
                listId: listId,
                store: container.sharedListsStore,
                searchText: $searchText,
                selection: $selection,
                onToggleInspector: toggleInspector
            )
        }
    }

    @ViewBuilder
    private func inspectorColumn(snapshot: TodoUiSnapshot) -> some View {
        switch selection {
        case .personalTask(let taskId):
            if let task = snapshot.tasks.first(where: { $0.id == taskId }) {
                MacTodoInspectorView(
                    task: task,
                    container: container,
                    onDeleted: { deleted in
                        if container.repository.deleteTask(taskId: deleted.id) {
                            selection = nil
                            showUndoBanner(UndoBannerPayload(
                                originatingUid: container.repository.activeUid,
                                message: "已删除「\(deleted.value.title)」",
                                restoreAction: .deletedTask(deleted)
                            ))
                        }
                    }
                )
            } else {
                emptyInspector
            }
        case .sharedTask(let listId, let taskId):
            if let sharedSnapshot = container.sharedListsStore.snapshotsByListId[listId],
               let task = sharedSnapshot.tasks.first(where: { $0.id == taskId && $0.deletedAt == nil })
            {
                MacSharedTaskInspectorView(
                    listId: listId,
                    task: task,
                    snapshot: sharedSnapshot,
                    store: container.sharedListsStore,
                    onDeleted: {
                        selection = nil
                    }
                )
            } else {
                emptyInspector
            }
        case nil:
            emptyInspector
        }
    }

    private var emptyInspector: some View {
        VStack(spacing: 10) {
            Image(systemName: "checklist")
                .font(.system(size: 30, weight: .light))
                .foregroundStyle(.tertiary)
                .accessibilityHidden(true)
            Text("选择待办以查看详情")
                .font(.body.weight(.medium))
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func showSmartAddToast(_ notice: SmartAddSavedNotice) {
        undoDismissTask?.cancel()
        smartAddToastDismissTask?.cancel()
        withAnimation(.snappy) {
            undoPayload = nil
            smartAddToast = notice
        }
        smartAddToastDismissTask = Task {
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled else { return }
            withAnimation {
                if smartAddToast?.id == notice.id {
                    smartAddToast = nil
                }
            }
        }
    }

    private func showUndoBanner(_ payload: UndoBannerPayload) {
        undoDismissTask?.cancel()
        smartAddToastDismissTask?.cancel()
        withAnimation(.snappy) {
            smartAddToast = nil
            undoPayload = payload
        }
        undoDismissTask = Task {
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled else { return }
            withAnimation {
                if undoPayload?.id == payload.id {
                    undoPayload = nil
                }
            }
        }
    }

    private func performUndo(_ payload: UndoBannerPayload) {
        undoDismissTask?.cancel()
        undoPayload = nil
        guard container.repository.activeUid == payload.originatingUid else { return }
        switch payload.restoreAction {
        case .status(
            let taskId,
            let previousStatus,
            let spawnedChildId,
            let expectedParentVersion,
            let expectedParentUpdatedAt,
            let expectedChildVersion,
            let expectedChildUpdatedAt
        ):
            _ = container.repository.undoStatusTransition(
                taskId: taskId,
                previousStatus: previousStatus,
                spawnedChildId: spawnedChildId,
                expectedCurrentVersion: expectedParentVersion,
                expectedCurrentUpdatedAt: expectedParentUpdatedAt,
                expectedChildVersion: expectedChildVersion,
                expectedChildUpdatedAt: expectedChildUpdatedAt
            )
        case .deletedTask(let task):
            if let restored = container.repository.restoreDeletedTask(task) {
                selection = .personalTask(restored.id)
            }
        case .movedList(let taskId, let previousListId):
            _ = container.repository.updateTask(taskId: taskId, listId: .set(previousListId))
        case .dueDates(let items):
            _ = container.repository.restoreTaskDueDates(items)
        }
    }
}

private struct MacGroupModalsModifier: ViewModifier {
    let repo: TodoRepository
    @Binding var isCreateListPresented: Bool
    @Binding var newListTitle: String
    @Binding var newListTargetGroup: TodoListGroupRef?
    @Binding var activeRoute: WorkspaceRoute
    @Binding var assigningNewGroupList: TodoListItem?
    @Binding var newGroupNameText: String
    @Binding var renamingGroup: TodoListGroupRef?
    @Binding var renameGroupTitle: String
    @Binding var ungroupingGroup: TodoListGroupRef?
    @Binding var isReorderGroupsPresented: Bool
    @Binding var reorderDraftGroups: [TodoListGroupRef]

    func body(content: Content) -> some View {
        content
            .alert("新建清单", isPresented: $isCreateListPresented) {
                TextField("清单名称", text: $newListTitle)
                Button("创建") {
                    let trimmed = newListTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty, let created = repo.createList(title: trimmed, group: newListTargetGroup) {
                        activeRoute = .personal(.customList(created.id))
                    }
                    newListTargetGroup = nil
                }
                Button("取消", role: .cancel) {
                    newListTargetGroup = nil
                }
            }
            .alert("新建分组并移入清单", isPresented: Binding(
                get: { assigningNewGroupList != nil },
                set: { if !$0 { assigningNewGroupList = nil } }
            )) {
                TextField("分组名称", text: $newGroupNameText)
                Button("确定") {
                    let trimmed = newGroupNameText.trimmingCharacters(in: .whitespacesAndNewlines)
                    if let list = assigningNewGroupList, !trimmed.isEmpty {
                        let ref = TodoListGroupRef(id: UUID().uuidString.lowercased(), name: trimmed)
                        _ = repo.setListGroup(listId: list.id, group: ref)
                    }
                    assigningNewGroupList = nil
                }
                Button("取消", role: .cancel) {
                    assigningNewGroupList = nil
                }
            }
            .alert("重命名分组", isPresented: Binding(
                get: { renamingGroup != nil },
                set: { if !$0 { renamingGroup = nil } }
            )) {
                TextField("分组名称", text: $renameGroupTitle)
                Button("保存") {
                    if let target = renamingGroup {
                        _ = repo.renameListGroup(groupId: target.id, newName: renameGroupTitle)
                    }
                    renamingGroup = nil
                }
                Button("取消", role: .cancel) { renamingGroup = nil }
            }
            .confirmationDialog(
                "解散分组「\(ungroupingGroup?.name ?? "")」？",
                isPresented: Binding(
                    get: { ungroupingGroup != nil },
                    set: { if !$0 { ungroupingGroup = nil } }
                ),
                titleVisibility: .visible
            ) {
                Button("解散分组（清单保留）", role: .destructive) {
                    if let target = ungroupingGroup {
                        _ = repo.ungroupLists(groupId: target.id)
                    }
                    ungroupingGroup = nil
                }
                Button("取消", role: .cancel) { ungroupingGroup = nil }
            }
            .sheet(isPresented: $isReorderGroupsPresented) {
                MacReorderGroupsSheet(
                    draftGroups: $reorderDraftGroups,
                    onCancel: { isReorderGroupsPresented = false },
                    onConfirm: { orderedIds in
                        repo.reorderListGroups(orderedIds: orderedIds)
                        isReorderGroupsPresented = false
                    }
                )
            }
    }
}

private struct MacReorderGroupsSheet: View {
    @Binding var draftGroups: [TodoListGroupRef]
    let onCancel: () -> Void
    let onConfirm: ([String]) -> Void

    var body: some View {
        NavigationStack {
            List {
                ForEach(Array(draftGroups.enumerated()), id: \.element.id) { index, group in
                    HStack(spacing: 10) {
                        Image(systemName: "folder")
                            .foregroundStyle(.secondary)
                        Text(group.name)
                        Spacer()
                        Button {
                            guard index > 0 else { return }
                            draftGroups.swapAt(index, index - 1)
                        } label: {
                            Image(systemName: "chevron.up")
                        }
                        .buttonStyle(.borderless)
                        .disabled(index == 0)

                        Button {
                            guard index < draftGroups.count - 1 else { return }
                            draftGroups.swapAt(index, index + 1)
                        } label: {
                            Image(systemName: "chevron.down")
                        }
                        .buttonStyle(.borderless)
                        .disabled(index == draftGroups.count - 1)
                    }
                }
                .onMove { source, destination in
                    draftGroups.move(fromOffsets: source, toOffset: destination)
                }
            }
            .navigationTitle("调整分组顺序")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消", action: onCancel)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") {
                        onConfirm(draftGroups.map(\.id))
                    }
                    .keyboardShortcut(.defaultAction)
                }
            }
        }
        .frame(minWidth: 340, minHeight: 280)
    }
}
