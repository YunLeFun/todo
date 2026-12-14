import SwiftUI

struct MacTodoRootView: View {
    @Bindable var container: TodoAppContainer

    @State private var activeRoute: WorkspaceRoute = .personal(.today)
    @State private var sortMode: TodoSortMode = .default
    @State private var searchText: String = ""
    @State private var selection: MacTodoSelection?
    @State private var isInspectorPresented: Bool = true
    @State private var quickAddFocusTrigger: Int = 0

    @State private var undoPayload: UndoBannerPayload?
    @State private var undoDismissTask: Task<Void, Never>?

    @State private var isCreateListPresented: Bool = false
    @State private var newListTitle: String = ""
    @State private var renamingList: TodoListItem?
    @State private var renameListTitle: String = ""
    @State private var deletingList: TodoListItem?

    @State private var createSharedRequest: CreateSharedListRequest?
    @State private var isJoinSharedSheetPresented: Bool = false
    @State private var joinSharedInitialInput: String = ""

    var body: some View {
        let repo = container.repository
        let snapshot = repo.snapshot

        NavigationSplitView {
            MacTodoSidebarView(
                container: container,
                activeRoute: $activeRoute,
                onCreateList: {
                    newListTitle = ""
                    isCreateListPresented = true
                },
                onRenameList: { list in
                    renamingList = list
                    renameListTitle = list.value.title
                },
                onDeleteList: { list in
                    deletingList = list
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
            }
        }
        .focusedSceneValue(\.macFocusQuickAdd) {
            quickAddFocusTrigger += 1
        }
        .focusedSceneValue(\.macCreateNewList) {
            newListTitle = ""
            isCreateListPresented = true
        }
        .focusedSceneValue(\.macSyncNow) {
            Task { await container.syncNow() }
        }
        .focusedSceneValue(\.macToggleInspector) {
            isInspectorPresented.toggle()
        }
        .focusedSceneValue(\.macJoinSharedList) {
            if container.authSnapshot.status == .authenticated {
                joinSharedInitialInput = ""
                isJoinSharedSheetPresented = true
            }
        }
        .focusedSceneValue(\.macSelectFilter) { filter in
            activeRoute = .personal(filter)
        }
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
        .alert("新建清单", isPresented: $isCreateListPresented) {
            TextField("清单名称", text: $newListTitle)
            Button("创建") {
                let trimmed = newListTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty, let created = repo.createList(title: trimmed) {
                    activeRoute = .personal(.customList(created.id))
                }
            }
            Button("取消", role: .cancel) {}
        }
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
        .confirmationDialog(
            "删除清单「\(deletingList?.value.title ?? "")」？",
            isPresented: Binding(
                get: { deletingList != nil },
                set: { if !$0 { deletingList = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button("删除清单（待办移入收集箱）", role: .destructive) {
                if let target = deletingList {
                    repo.deleteList(listId: target.id)
                    if case let .personal(.customList(id)) = activeRoute, id == target.id {
                        activeRoute = .personal(.inbox)
                    }
                }
                deletingList = nil
            }
            Button("取消", role: .cancel) { deletingList = nil }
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
        .onChange(of: container.pendingDeepLinkTaskId, initial: true) { _, taskId in
            guard let taskId else { return }
            if let task = repo.getTask(taskId: taskId) {
                selection = .personalTask(task.id)
                isInspectorPresented = true
            }
            container.pendingDeepLinkTaskId = nil
        }
        .onChange(of: container.requestedFilterKey, initial: true) { _, key in
            guard let key else { return }
            let validIds = Set(snapshot.lists.map(\.id))
            let filter = TodoFilter.from(storageKey: key, validListIds: validIds)
            activeRoute = .personal(filter)
            container.requestedFilterKey = nil
        }
        .onChange(of: container.pendingSharedInviteInput, initial: true) { _, inviteInput in
            guard let inviteInput else { return }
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
            if case let .shared(listId) = activeRoute,
               !sharedLists.contains(where: { $0.id == listId }),
               !container.sharedListsStore.isLoadingInventory
            {
                activeRoute = .personal(.today)
            }
        }
        .onChange(of: snapshot.activeUid) { _, _ in
            undoDismissTask?.cancel()
            undoPayload = nil
            selection = nil
            createSharedRequest = nil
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
                sortMode: $sortMode,
                searchText: $searchText,
                isInspectorPresented: $isInspectorPresented,
                quickAddFocusTrigger: quickAddFocusTrigger,
                onRenameList: { list in
                    renamingList = list
                    renameListTitle = list.value.title
                },
                onDeleteList: { list in
                    deletingList = list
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
                listId: listId,
                store: container.sharedListsStore,
                selection: $selection,
                isInspectorPresented: $isInspectorPresented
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
        ContentUnavailableView {
            Label("未选择待办", systemImage: "sidebar.right")
        } description: {
            Text("从中间列表选中任意待办，即可在此查看或编辑详情、子步骤与提醒。")
        }
    }

    private func showUndoBanner(_ payload: UndoBannerPayload) {
        undoDismissTask?.cancel()
        withAnimation(.snappy) {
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
        case .status(let taskId, let previousStatus, let spawnedChildId):
            _ = container.repository.undoStatusTransition(
                taskId: taskId,
                previousStatus: previousStatus,
                spawnedChildId: spawnedChildId
            )
        case .deletedTask(let task):
            if let restored = container.repository.restoreDeletedTask(task) {
                selection = .personalTask(restored.id)
            }
        }
    }
}
