import SwiftUI
import EventKit
import Combine

struct TodoRootView: View {
    @Bindable var container: TodoAppContainer
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var activeRoute: WorkspaceRoute
    @State private var routeUid: String
    @State private var compactPath: [WorkspaceRoute]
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
            supportsOverview: true
        )
        _activeRoute = State(initialValue: .personal(initial.filter))
        _routeUid = State(initialValue: uid)
        _compactPath = State(initialValue: initial.showOverview ? [] : [.personal(initial.filter)])
        _pendingStartupSharedListId = State(initialValue: initial.pendingSharedListId)
    }
    @State private var selectedTaskForDetail: TodoTaskItem?
    @State private var isSuggestionsPresented: Bool = false
    @State private var renamingListId: String?
    @State private var renameListText: String = ""
    @State private var deletingListId: String?
    @State private var undoPayload: UndoBannerPayload?
    @State private var undoDismissTask: Task<Void, Never>?
    @State private var smartAddToast: SmartAddSavedNotice?
    @State private var smartAddToastDismissTask: Task<Void, Never>?
    @State private var createSharedRequest: CreateSharedListRequest?
    @State private var quickCopyBannerListId: String?
    @State private var isJoinSharedSheetPresented: Bool = false
    @State private var isSharedHelpSheetPresented: Bool = false
    @State private var joinSharedInitialInput: String = ""

    @State private var calendarOfferUid: String?

    private func offerCalendar(_ task: TodoTaskItem?) {
        let uid = container.repository.activeUid
        guard let task, CalendarEntry(task.value) != nil, container.calendarSync.shouldOffer(uid),
              container.authSnapshot.status != .reauthRequired else { return }
        calendarOfferUid = uid
    }

    private var navigationContent: some View {
        let repo = container.repository
        let snapshot = repo.snapshot
        let authSnapshot = container.authSnapshot

        return primaryNavigationView(repo: repo, snapshot: snapshot)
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
                get: { !container.isAccountSheetPresented && container.pendingGuestMigrationPrompt != nil },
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
        .alert("无法打开共享待办", isPresented: Binding(
            get: { container.sharedLinkError != nil },
            set: { if !$0 { container.sharedLinkError = nil } }
        )) {
            Button("确定", role: .cancel) { container.sharedLinkError = nil }
        } message: {
            Text(container.sharedLinkError ?? "")
        }
        .onChange(of: container.pendingSharedTaskLink, initial: true) { _, link in
            guard let link else { return }
            pendingStartupSharedListId = nil
            selectedTaskForDetail = nil
            selectRoute(.shared(link.listId))
        }
        .onChange(of: container.pendingDeepLinkTaskId, initial: true) { _, newTaskId in
            guard let newTaskId else { return }
            pendingStartupSharedListId = nil
            if let task = repo.getTask(taskId: newTaskId) {
                selectedTaskForDetail = task
            }
            container.pendingDeepLinkTaskId = nil
        }
        .onChange(of: container.requestedFilterKey, initial: true) { _, key in
            guard let key else { return }
            pendingStartupSharedListId = nil
            let validIds = Set(snapshot.lists.map(\.id))
            let target = TodoFilter.from(storageKey: key, validListIds: validIds)
            selectRoute(.personal(target))
            container.requestedFilterKey = nil
        }
        .onChange(of: container.pendingSharedInviteInput, initial: true) { _, inviteInput in
            guard let inviteInput else { return }
            pendingStartupSharedListId = nil
            joinSharedInitialInput = inviteInput
            isJoinSharedSheetPresented = true
            container.pendingSharedInviteInput = nil
        }
        .onChange(of: compactPath) { _, path in
            guard routeUid == snapshot.activeUid else { return }
            if let last = path.last {
                activeRoute = last
            }
            guard horizontalSizeClass != .regular else { return }
            let key = path.last?.storageKey ?? "overview"
            if suppressNextRouteSaveKey == key {
                suppressNextRouteSaveKey = nil
                return
            }
            suppressNextRouteSaveKey = nil
            pendingStartupSharedListId = nil
            StartupViewPreferences.saveLastViewKey(key, uid: container.repository.activeUid)
        }
        .onChange(of: snapshot.lists) { _, lists in
            // A session change can replace the lists before its route is restored.
            // Never save a fallback for the previous account under the new uid.
            guard routeUid == snapshot.activeUid else { return }
            if case let .personal(.customList(id)) = activeRoute, !lists.contains(where: { $0.id == id }) {
                selectRoute(.personal(.all))
            }
        }
        .onChange(of: container.sharedListsStore.lists) { _, sharedLists in
            guard routeUid == snapshot.activeUid else { return }
            resolvePendingStartupSharedList()
            if case let .shared(listId) = activeRoute,
               !sharedLists.contains(where: { $0.id == listId }),
               !container.sharedListsStore.isLoadingInventory
            {
                selectRoute(.personal(.today))
            }
        }
        .onChange(of: container.sharedListsStore.isLoadingInventory) { _, _ in
            resolvePendingStartupSharedList()
        }
        .onChange(of: container.sharedListsStore.hasLoadedInventory, initial: true) { _, _ in
            resolvePendingStartupSharedList()
        }
        .onChange(of: snapshot.activeUid, initial: true) { _, uid in
            TagColorPreferences.shared.activate(uid)
        }
        .onChange(of: snapshot.activeUid) { _, newUid in
            undoDismissTask?.cancel()
            undoPayload = nil
            smartAddToastDismissTask?.cancel()
            smartAddToast = nil
            selectedTaskForDetail = nil
            isSuggestionsPresented = false
            renamingListId = nil
            deletingListId = nil
            createSharedRequest = nil
            quickCopyBannerListId = nil
            isJoinSharedSheetPresented = false
            container.isQuickAddPresented = false
            container.isSmartAddPresented = false
            applyStartupTarget(uid: newUid, lists: snapshot.lists)
        }
        .onChange(of: authSnapshot.status) { _, status in
            if status != .authenticated {
                pendingStartupSharedListId = nil
                createSharedRequest = nil
                quickCopyBannerListId = nil
            }
        }
        .onChange(of: authSnapshot.sessionId) { _, _ in
            createSharedRequest = nil
            quickCopyBannerListId = nil
        }
        .onChange(of: activeRoute) { _, route in
            guard routeUid == snapshot.activeUid else { return }
            selectedTaskForDetail = nil
            if horizontalSizeClass == .regular {
                let key = route.storageKey
                if suppressNextRouteSaveKey == key {
                    suppressNextRouteSaveKey = nil
                } else {
                    suppressNextRouteSaveKey = nil
                    pendingStartupSharedListId = nil
                    StartupViewPreferences.saveLastViewKey(key, uid: container.repository.activeUid)
                }
            }
            if case let .shared(listId) = route {
                if quickCopyBannerListId != listId {
                    quickCopyBannerListId = nil
                }
            } else {
                quickCopyBannerListId = nil
            }
        }
    }

    private var sharingPresentation: some View {
        let repo = container.repository
        let snapshot = repo.snapshot

        return navigationContent
        .sheet(item: $createSharedRequest) { req in
            CreateSharedListSheet(
                store: container.sharedListsStore,
                personalLists: snapshot.lists,
                personalTasks: snapshot.tasks,
                request: req,
                onCreated: { listId, fromQuickCopy, isPartial in
                    quickCopyBannerListId = (!isPartial && fromQuickCopy) ? listId : nil
                    selectRoute(.shared(listId))
                }
            )
        }
        .sheet(isPresented: $isJoinSharedSheetPresented) {
            JoinSharedListSheet(
                store: container.sharedListsStore,
                initialInput: joinSharedInitialInput,
                onJoined: { listId in
                    selectRoute(.shared(listId))
                }
            )
        }
        .sheet(isPresented: $isSharedHelpSheetPresented) {
            SharedHelpSheet(
                isAuthenticated: container.authSnapshot.status == .authenticated,
                onOpenSignIn: {
                    container.isAccountSheetPresented = true
                },
                onOpenCreate: {
                    openCreateSharedList()
                },
                onOpenJoin: {
                    joinSharedInitialInput = ""
                    isJoinSharedSheetPresented = true
                }
            )
        }
        .alert("共享清单提醒", isPresented: Binding(
            get: { container.sharedListsStore.removedListNotice != nil },
            set: { if !$0 { container.sharedListsStore.clearRemovedListNotice() } }
        )) {
            Button("确定", role: .cancel) { container.sharedListsStore.clearRemovedListNotice() }
        } message: {
            Text(container.sharedListsStore.removedListNotice ?? "")
        }
    }

    private var detailPresentation: some View {
        let repo = container.repository
        let snapshot = repo.snapshot
        let authSnapshot = container.authSnapshot

        return sharingPresentation
        .sheet(item: $selectedTaskForDetail) { task in
            let sheetUid = repo.activeUid
            let latest = repo.getTask(taskId: task.id) ?? task
            TaskDetailSheet(
                task: latest,
                lists: snapshot.lists,
                availableTags: TodoTagHelper.availableTags(from: snapshot.tasks),
                onRequestNotificationPermission: {
                    await container.notificationScheduler.requestAuthorizationIfNeeded()
                },
                onToggleCompleteImmediate: { taskId, isCompleted in
                    guard repo.activeUid == sheetUid else { return false }
                    return repo.setTaskStatus(
                        taskId: taskId,
                        status: isCompleted ? .completed : .notStarted
                    ) != nil
                },
                attachmentManager: container.attachmentManager,
                isAuthenticated: authSnapshot.status == .authenticated,
                attachmentsEnabled: container.entitlements?.attachments.enabled ?? true,
                onUploadAttachment: { taskId, data, filename in
                    guard repo.activeUid == sheetUid else { return false }
                    return await container.uploadTaskAttachment(taskId: taskId, data: data, filename: filename)
                },
                onDeleteAttachment: { taskId, attachmentId in
                    guard repo.activeUid == sheetUid else { return false }
                    return await container.deleteTaskAttachment(taskId: taskId, attachmentId: attachmentId)
                },
                onSave: { taskId, title, completed, important, listId, dueDateKey, noteText, reminderDateTime, isReminderOn, reminders, recurrence, myDayDate, checklistItems, checklistChanges, tags in
                    guard repo.activeUid == sheetUid else {
                        return "账号已切换，已取消保存以免写入错误账号"
                    }
                    let saved = repo.updateTask(
                        taskId: taskId,
                        title: title,
                        completed: completed,
                        important: important,
                        listId: listId,
                        dueDateKey: dueDateKey,
                        noteText: noteText,
                        reminderDateTime: reminderDateTime,
                        isReminderOn: isReminderOn,
                        reminders: reminders,
                        recurrence: recurrence,
                        myDayDate: myDayDate,
                        tags: tags,
                        checklistItems: checklistItems,
                        checklistChanges: checklistChanges
                    )
                    if saved == nil {
                        let msg = repo.lastActionError ?? "保存失败，请检查输入内容"
                        repo.clearActionError()
                        return msg
                    }
                    if case .set = dueDateKey { offerCalendar(saved) }
                    if case .set = reminderDateTime { offerCalendar(saved) }
                    if case .set = reminders { offerCalendar(saved) }
                    return nil
                },
                onDelete: { taskId in
                    guard repo.activeUid == sheetUid else { return }
                    if let target = repo.getTask(taskId: taskId),
                       repo.deleteTask(taskId: taskId)
                    {
                        showUndo(
                            UndoBannerPayload(
                                originatingUid: sheetUid,
                                message: "已删除「\(target.value.title)」",
                                restoreAction: .deletedTask(target)
                            )
                        )
                    }
                }
            )
        }
    }

    private var taskSheets: some View {
        let repo = container.repository
        let snapshot = repo.snapshot
        let syncState = repo.syncState
        let authSnapshot = container.authSnapshot

        return detailPresentation
        .sheet(isPresented: Binding(
            get: { container.storageUnavailableError == nil && container.isAccountSheetPresented },
            set: { container.isAccountSheetPresented = $0 }
        )) {
            AccountSyncSheet(
                container: container,
                authSnapshot: authSnapshot,
                sharedHint: container.sharedHint,
                onReloadSharedHint: { container.reloadSharedHint() },
                snapshot: snapshot,
                syncState: syncState,
                guestMigratableCount: repo.localGuestMigratableCount(),
                entitlements: container.entitlements,
                isLoadingEntitlements: container.isLoadingEntitlements,
                onStartLogin: { switchAccount in
                    await container.startLogin(switchAccount: switchAccount)
                },
                onUpgradeProfileScope: {
                    await container.upgradeProfileScope()
                },
                onRefreshProfileIfNeeded: { force in
                    await container.refreshProfileIfNeeded(force: force)
                },
                onRefreshEntitlements: { force in
                    await container.refreshEntitlements(force: force)
                },
                onSyncNow: {
                    await container.syncNow()
                },
                onMigrateLocalData: {
                    container.migrateLocalGuestData()
                },
                pendingGuestMigrationPrompt: container.pendingGuestMigrationPrompt,
                onConfirmGuestMigration: {
                    container.confirmPendingGuestMigration()
                },
                onDismissGuestMigration: {
                    container.dismissPendingGuestMigrationPrompt()
                },
                onExportBackupJson: {
                    repo.exportBackupJson()
                },
                onImportBackupJson: { rawJson, expectedUid, expectedSessionId in
                    try repo.importBackupJson(rawJson, expectedUid: expectedUid, expectedSessionId: expectedSessionId)
                },
                microsoftSyncStore: container.microsoftSyncStore,
                onCloudTodosSynced: {
                    await container.syncNow()
                },
                accountClient: container.makeAccountClient(),
                onAccountDeletionSubmitted: {
                    container.handleAccountDeletionSubmitted()
                },
                onSignOut: {
                    container.signOut()
                }
            )
        }
        .sheet(isPresented: Binding(
            get: { container.storageUnavailableError == nil && container.isQuickAddPresented },
            set: { container.isQuickAddPresented = $0 }
        )) {
            let sheetUid = repo.activeUid
            let defaultListId: String? = if case let .personal(.customList(id)) = activeRoute { id } else { nil }
            QuickAddSheet(container: container, lists: snapshot.quickAddLists, defaultListId: defaultListId) { title, listId, important, dueDateKey, myDayDate, noteText in
                guard repo.activeUid == sheetUid else {
                    return "账号已切换，请重新添加待办"
                }
                let created = repo.createTask(
                    title: title,
                    listId: listId,
                    important: important,
                    dueDateKey: dueDateKey,
                    noteText: noteText,
                    myDayDate: myDayDate
                )
                if created == nil {
                    let msg = repo.lastActionError ?? "添加失败，请检查标题和备注长度"
                    repo.clearActionError()
                    return msg
                }
                offerCalendar(created)
                return nil
            }
        }
        .sheet(isPresented: $container.isSmartAddPresented) {
            NavigationStack {
                SmartAddView(container: container, text: "") {
                    container.isSmartAddPresented = false
                }
            }
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $isSuggestionsPresented) {
            let sheetUid = repo.activeUid
            MyDaySuggestionsSheet(
                tasks: snapshot.tasks,
                lists: snapshot.lists,
                onAddToMyDay: { task in
                    guard repo.activeUid == sheetUid else { return }
                    repo.toggleTaskMyDay(taskId: task.id)
                }
            )
        }
    }

    var body: some View {
        let repo = container.repository
        let snapshot = repo.snapshot

        return taskSheets
        .alert("重命名清单", isPresented: Binding(
            get: { renamingListId != nil },
            set: { if !$0 { renamingListId = nil } }
        )) {
            TextField("清单名称", text: $renameListText)
            Button("取消", role: .cancel) { renamingListId = nil }
            Button("保存") {
                if let id = renamingListId {
                    repo.renameList(listId: id, title: renameListText)
                }
                renamingListId = nil
            }
            .disabled(renameListText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .alert(
            deletingListDialogTitle(snapshot: snapshot),
            isPresented: Binding(
                get: { deletingListId != nil },
                set: { if !$0 { deletingListId = nil } }
            )
        ) {
            let memberCount = deletingListId.map { id in
                snapshot.tasks.filter { $0.value.listId == id }.count
            } ?? 0
            Button(memberCount > 0 ? "仅删除清单（待办移至收集箱）" : "确认删除", role: memberCount > 0 ? nil : .destructive) {
                if let id = deletingListId {
                    repo.deleteList(listId: id, deleteTasks: false)
                }
                deletingListId = nil
            }
            if memberCount > 0 {
                Button("同时删除清单与待办（\(memberCount) 条）", role: .destructive) {
                    if let id = deletingListId {
                        repo.deleteList(listId: id, deleteTasks: true)
                    }
                    deletingListId = nil
                }
            }
            Button("取消", role: .cancel) { deletingListId = nil }
        } message: {
            let memberCount = deletingListId.map { id in
                snapshot.tasks.filter { $0.value.listId == id }.count
            } ?? 0
            Text(
                memberCount > 0
                    ? "该清单下共有 \(memberCount) 条待办（含已完成），请选择处理方式。同时删除将同步到云端且无法恢复。"
                    : "删除操作会同步到云端，确认后无法恢复该清单。"
            )
        }
        .overlay(alignment: .bottom) {
            let isShowingTaskList = (horizontalSizeClass == .regular) || !compactPath.isEmpty
            if let undoPayload {
                floatingBottomToast(
                    id: undoPayload.id,
                    isShowingTaskList: isShowingTaskList,
                    onDismiss: {
                        undoDismissTask?.cancel()
                        withAnimation { self.undoPayload = nil }
                    }
                ) {
                    HStack(spacing: 12) {
                        Text(undoPayload.message)
                            .font(.subheadline)
                            .lineLimit(1)
                        Spacer()
                        Button("撤销") {
                            undoDismissTask?.cancel()
                            withAnimation { self.undoPayload = nil }
                            guard undoPayload.originatingUid == repo.activeUid else { return }
                            switch undoPayload.restoreAction {
                            case .status(
                                let taskId,
                                let previousStatus,
                                let spawnedChildId,
                                let expectedParentVersion,
                                let expectedParentUpdatedAt,
                                let expectedChildVersion,
                                let expectedChildUpdatedAt
                            ):
                                TodoFeedbackEngine.shared.playTaskUncompleted()
                                withAnimation(.default) {
                                    _ = repo.undoStatusTransition(
                                        taskId: taskId,
                                        previousStatus: previousStatus,
                                        spawnedChildId: spawnedChildId,
                                        expectedCurrentVersion: expectedParentVersion,
                                        expectedCurrentUpdatedAt: expectedParentUpdatedAt,
                                        expectedChildVersion: expectedChildVersion,
                                        expectedChildUpdatedAt: expectedChildUpdatedAt
                                    )
                                }
                            case .deletedTask(let deleted):
                                TodoFeedbackEngine.shared.playLightTap()
                                withAnimation(.default) {
                                    _ = repo.restoreDeletedTask(deleted)
                                }
                            case .movedList(let taskId, let previousListId):
                                TodoFeedbackEngine.shared.playLightTap()
                                withAnimation(.default) {
                                    _ = repo.updateTask(taskId: taskId, listId: .set(previousListId))
                                }
                            case .dueDates(let items):
                                TodoFeedbackEngine.shared.playLightTap()
                                withAnimation(.default) {
                                    _ = repo.restoreTaskDueDates(items)
                                }
                            }
                        }
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(TodoColors.accent)
                        Button {
                            undoDismissTask?.cancel()
                            withAnimation { self.undoPayload = nil }
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                                .frame(width: 32, height: 32)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("关闭撤销提示")
                    }
                }
            } else if let notice = smartAddToast {
                floatingBottomToast(
                    id: notice.id,
                    isShowingTaskList: isShowingTaskList,
                    onDismiss: {
                        smartAddToastDismissTask?.cancel()
                        withAnimation { smartAddToast = nil }
                    }
                ) {
                    HStack(spacing: 10) {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(TodoColors.todayGreen)
                        Text("已添加 \(notice.count) 条待办")
                            .font(.subheadline)
                            .lineLimit(1)
                        Spacer()
                        Button {
                            smartAddToastDismissTask?.cancel()
                            withAnimation { smartAddToast = nil }
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                                .frame(width: 32, height: 32)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("关闭添加提示")
                    }
                }
            }
        }
        .onChange(of: container.smartAddSavedNotice) { _, notice in
            guard let notice else { return }
            container.smartAddSavedNotice = nil
            guard notice.uid == repo.activeUid else { return }
            showSmartAddToast(notice)
            if notice.hasDatedTask,
               container.calendarSync.shouldOffer(notice.uid),
               container.authSnapshot.status != .reauthRequired
            {
                calendarOfferUid = notice.uid
            }
        }
        .safeAreaInset(edge: .top) {
            if let uid = calendarOfferUid, uid == repo.activeUid, container.calendarSync.shouldOffer(uid) {
                CalendarOffer(container: container, uid: uid) { calendarOfferUid = nil }
            }
        }
        .onChange(of: repo.activeUid) { calendarOfferUid = nil }
        .onReceive(NotificationCenter.default.publisher(for: .EKEventStoreChanged)
            .debounce(for: .seconds(1), scheduler: RunLoop.main)) { _ in
            guard !TodoConfig.isRunningUnderXCTest, container.storageUnavailableError == nil,
                  container.calendarSync.enabled(for: repo.activeUid) else { return }
            Task { await container.calendarSync.reconcile(container: container) }
        }
        .completionFireworksHost()
    }

    @ViewBuilder
    private func primaryNavigationView(repo _: TodoRepository, snapshot _: TodoUiSnapshot) -> some View {
        if let storageError = container.storageUnavailableError {
            NavigationStack {
                ContentUnavailableView {
                    Label("本地数据库不可用", systemImage: "externaldrive.badge.exclamationmark")
                } description: {
                    Text(storageError)
                } actions: {
                    Button("重试打开") {
                        container.retryOpenStorage()
                    }
                    .buttonStyle(.borderedProminent)
                }
                .navigationTitle("云待办")
            }
        } else if horizontalSizeClass == .regular {
            NavigationSplitView {
                overviewPane(isSidebar: true)
            } detail: {
                NavigationStack {
                    detailDestination(route: activeRoute, showSidebarTrigger: false)
                }
            }
        } else {
            NavigationStack(path: $compactPath) {
                overviewPane(isSidebar: false)
                    .navigationDestination(for: WorkspaceRoute.self) { route in
                        detailDestination(route: route, showSidebarTrigger: false)
                    }
            }
        }
    }

    private func deletingListDialogTitle(snapshot: TodoUiSnapshot) -> String {
        let title = deletingListId.flatMap { snapshot.listTitle(byId: $0) } ?? ""
        return "删除清单「\(title)」？"
    }

    private func overviewPane(isSidebar: Bool) -> some View {
        let repo = container.repository
        return ListsOverviewView(
            snapshot: repo.snapshot,
            syncState: repo.syncState,
            authSnapshot: container.authSnapshot,
            sharedStore: container.sharedListsStore,
            activeRoute: $activeRoute,
            isSidebarMode: isSidebar,
            onSelectRoute: { route in
                selectRoute(route)
            },
            onOpenCreateSharedList: {
                openCreateSharedList()
            },
            onCopyListToShared: { listId in
                openCreateSharedList(sourceListId: listId)
            },
            onOpenJoinSharedList: {
                joinSharedInitialInput = ""
                isJoinSharedSheetPresented = true
            },
            onOpenSharedHelp: {
                isSharedHelpSheetPresented = true
            },
            onCreateList: { title, group in
                if let created = repo.createList(title: title, group: group) {
                    selectRoute(.personal(.customList(created.id)))
                }
            },
            onRenameList: { listId, newTitle in
                repo.renameList(listId: listId, title: newTitle)
            },
            onAssignListGroup: { listId, group in
                repo.setListGroup(listId: listId, group: group)
            },
            onDeleteList: { listId, deleteTasks, expectedUid in
                Task {
                    _ = await repo.deleteListAsync(listId: listId, deleteTasks: deleteTasks, expectedUid: expectedUid)
                }
            },
            onRenameGroup: { groupId, newName in
                repo.renameListGroup(groupId: groupId, newName: newName)
            },
            onUngroup: { groupId in
                repo.ungroupLists(groupId: groupId)
            },
            onToggleGroupCollapsed: { groupId in
                repo.toggleListGroupCollapsed(groupId: groupId)
            },
            onMoveSidebarItem: { drag, groupId, next in
                drag.move(to: groupId, before: next, repository: repo)
            },
            onReorderGroups: { orderedIds in
                repo.reorderListGroups(orderedIds: orderedIds)
            },
            onOpenAccountSheet: {
                container.isAccountSheetPresented = true
            },
            onOpenQuickAdd: {
                container.openAddShortcut("quick-add")
            },
            onOpenSmartAdd: {
                container.openAddShortcut("smart-add")
            },
            onToggleComplete: { task in
                withAnimation(.default) {
                    _ = toggleCompleteWithUndo(task)
                }
            },
            onToggleImportant: { task in
                repo.toggleTaskImportant(taskId: task.id)
            },
            onSelectTask: { task in
                selectedTaskForDetail = task
            }
        )
    }

    @ViewBuilder
    private func detailDestination(route: WorkspaceRoute, showSidebarTrigger: Bool) -> some View {
        switch route {
        case .personal(let filter):
            taskListPane(filter: filter, showSidebarTrigger: showSidebarTrigger)
        case .shared(let listId):
            SharedListView(
                container: container,
                listId: listId,
                store: container.sharedListsStore,
                showSidebarTrigger: showSidebarTrigger,
                onOpenOverview: {
                    compactPath = []
                },
                onOpenAccountSheet: {
                    container.isAccountSheetPresented = true
                },
                onOpenSharedHelp: {
                    isSharedHelpSheetPresented = true
                },
                showQuickCopyInviteBanner: quickCopyBannerListId == listId,
                onDismissQuickCopyInviteBanner: {
                    if quickCopyBannerListId == listId {
                        quickCopyBannerListId = nil
                    }
                }
            )
            .id(listId)
        }
    }

    private func taskListPane(filter: TodoFilter, showSidebarTrigger: Bool) -> some View {
        let repo = container.repository
        return TaskListView(
            filter: filter,
            snapshot: repo.snapshot,
            syncState: repo.syncState,
            authSnapshot: container.authSnapshot,
            showSidebarTrigger: showSidebarTrigger,
            onOpenOverview: {
                compactPath = []
            },
            onOpenAccountSheet: {
                container.isAccountSheetPresented = true
            },
            onOpenSuggestions: {
                isSuggestionsPresented = true
            },
            onSyncNow: {
                await container.syncNow()
            },
            onDismissSyncNotices: {
                repo.clearSyncNotices()
            },
            onToggleComplete: { task in
                toggleCompleteWithUndo(task)
            },
            onUndoStatus: { taskId, previousStatus, spawnedChildId in
                undoStatusTransition(
                    taskId: taskId,
                    previousStatus: previousStatus,
                    spawnedChildId: spawnedChildId
                )
            },
            onToggleImportant: { task in
                repo.toggleTaskImportant(taskId: task.id)
            },
            onToggleMyDay: { task in
                repo.toggleTaskMyDay(taskId: task.id)
            },
            onDeleteTask: { task in
                let uid = repo.activeUid
                if repo.deleteTask(taskId: task.id) {
                    showUndo(
                        UndoBannerPayload(
                            originatingUid: uid,
                            message: "已删除「\(task.value.title)」",
                            restoreAction: .deletedTask(task)
                        )
                    )
                }
            },
            onSelectTask: { task in
                selectedTaskForDetail = task
            },
            onQuickAdd: { title, listId, important, dueDateKey, myDayDate, tags in
                let created = repo.createTask(
                    title: title,
                    listId: listId,
                    important: important,
                    dueDateKey: dueDateKey,
                    myDayDate: myDayDate,
                    tags: tags
                )
                offerCalendar(created)
                return created != nil
            },
            onRenameCustomList: { listId in
                renameListText = repo.snapshot.listTitle(byId: listId) ?? ""
                renamingListId = listId
            },
            onDeleteCustomList: { listId in
                deletingListId = listId
            },
            onCopyCustomListToShared: { listId in
                openCreateSharedList(sourceListId: listId)
            },
            onMoveTasks: { orderedTasks, fromOffsets, toOffset in
                repo.reorderTasks(orderedTasks: orderedTasks, fromOffsets: fromOffsets, toOffset: toOffset)
            },
            onMoveTaskToList: { task, targetListId in
                let previousListId = task.value.listId
                guard previousListId != targetListId else { return }
                let uid = repo.activeUid
                if repo.updateTask(taskId: task.id, listId: .set(targetListId)) != nil {
                    TodoFeedbackEngine.shared.playLightTap()
                    let targetName = targetListId.flatMap { repo.snapshot.listTitle(byId: $0) } ?? "收集箱"
                    showUndo(
                        UndoBannerPayload(
                            originatingUid: uid,
                            message: "已将「\(task.value.title)」移至「\(targetName)」",
                            restoreAction: .movedList(taskId: task.id, previousListId: previousListId)
                        )
                    )
                }
            },
            onUpdateTaskDueDate: { task, dueDateKey in
                let previousDueDateKey = task.value.dueDateKey
                guard previousDueDateKey != dueDateKey else { return }
                let uid = repo.activeUid
                if repo.updateTask(taskId: task.id, dueDateKey: .set(dueDateKey)) != nil {
                    TodoFeedbackEngine.shared.playLightTap()
                    if dueDateKey == nil {
                        showUndo(
                            UndoBannerPayload(
                                originatingUid: uid,
                                message: "已清除「\(task.value.title)」的截止日期",
                                restoreAction: .dueDates([TaskDueDateUndoItem(taskId: task.id, previousDueDateKey: previousDueDateKey)])
                            )
                        )
                    }
                }
            },
            onBatchOverdueDueDate: { taskIds, dueDateKey in
                let uid = repo.activeUid
                let changed = repo.batchUpdateOverdueDueDate(taskIds: taskIds, dueDateKey: dueDateKey)
                guard !changed.isEmpty else { return }
                TodoFeedbackEngine.shared.playLightTap()
                let msg = dueDateKey == nil
                    ? "已清除 \(changed.count) 项已逾期任务的截止日期"
                    : "已将 \(changed.count) 项已逾期任务顺延到今天"
                showUndo(
                    UndoBannerPayload(
                        originatingUid: uid,
                        message: msg,
                        restoreAction: .dueDates(changed)
                    )
                )
            }
        )
        .environment(container)
    }

    @discardableResult
    private func toggleCompleteWithUndo(_ task: TodoTaskItem) -> TaskCompletionOutcome? {
        let uid = container.repository.activeUid
        let prevStatus = task.value.status
        guard let outcome = container.repository.toggleTaskCompletedWithOutcome(taskId: task.id) else {
            return nil
        }
        if !outcome.task.value.isCompleted { TodoFeedbackEngine.shared.playTaskUncompleted() }
        let msg = outcome.task.value.isCompleted ? "已完成「\(task.value.title)」" : "已恢复未完成"
        showUndo(
            UndoBannerPayload(
                originatingUid: uid,
                message: msg,
                restoreAction: .status(
                    taskId: task.id,
                    previousStatus: prevStatus,
                    spawnedChildId: outcome.spawnedNextId,
                    expectedParentVersion: outcome.task.version,
                    expectedParentUpdatedAt: outcome.task.updatedAt,
                    expectedChildVersion: outcome.spawnedNextVersion,
                    expectedChildUpdatedAt: outcome.spawnedNextUpdatedAt
                )
            )
        )
        return outcome
    }

    private func undoStatusTransition(
        taskId: String,
        previousStatus: TodoStatus,
        spawnedChildId: String?
    ) {
        TodoFeedbackEngine.shared.playTaskUncompleted()
        if case .status(let pendingTaskId, _, _, _, _, _, _) = undoPayload?.restoreAction,
           pendingTaskId == taskId
        {
            undoDismissTask?.cancel()
            withAnimation {
                undoPayload = nil
            }
        }
        _ = container.repository.undoStatusTransition(
            taskId: taskId,
            previousStatus: previousStatus,
            spawnedChildId: spawnedChildId
        )
    }

    @ViewBuilder
    private func floatingBottomToast<Content: View>(
        id: UUID,
        isShowingTaskList: Bool,
        onDismiss: @escaping () -> Void,
        @ViewBuilder content: () -> Content
    ) -> some View {
        content()
            .padding(.leading, 16)
            .padding(.trailing, 8)
            .padding(.vertical, 8)
            .background(.ultraThickMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(.separator.opacity(0.4), lineWidth: 0.5)
            )
            .shadow(color: .black.opacity(0.14), radius: 10, y: 4)
            .padding(.horizontal, 16)
            .padding(.bottom, isShowingTaskList ? 74 : 16)
            .gesture(
                DragGesture(minimumDistance: 12)
                    .onEnded { value in
                        if value.translation.height > 16 {
                            onDismiss()
                        }
                    }
            )
            .id(id)
            .transition(.move(edge: .bottom).combined(with: .opacity))
    }

    private func showSmartAddToast(_ notice: SmartAddSavedNotice) {
        undoDismissTask?.cancel()
        smartAddToastDismissTask?.cancel()
        let message = "已添加 \(notice.count) 条待办"
        withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
            undoPayload = nil
            smartAddToast = notice
        }
        AccessibilityNotification.Announcement(message).post()
        smartAddToastDismissTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled else { return }
            withAnimation {
                if smartAddToast?.id == notice.id {
                    smartAddToast = nil
                }
            }
        }
    }

    private func showUndo(_ payload: UndoBannerPayload) {
        undoDismissTask?.cancel()
        smartAddToastDismissTask?.cancel()
        withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
            smartAddToast = nil
            undoPayload = payload
        }
        AccessibilityNotification.Announcement(payload.message).post()
        undoDismissTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled else { return }
            withAnimation {
                if undoPayload?.id == payload.id {
                    undoPayload = nil
                }
            }
        }
    }

    private func openCreateSharedList(sourceListId: String? = nil) {
        guard container.authSnapshot.status == .authenticated,
              let uid = container.authSnapshot.uid,
              container.repository.activeUid == uid
        else {
            container.isAccountSheetPresented = true
            return
        }
        createSharedRequest = CreateSharedListRequest(
            sourceListId: sourceListId,
            origin: sourceListId == nil ? .new : .quickCopy,
            uid: uid,
            sessionId: container.authSnapshot.sessionId
        )
    }

    private func applyStartupTarget(uid: String, lists: [TodoListItem]) {
        routeUid = uid
        let target = StartupViewPreferences.resolve(
            option: StartupViewPreferences.option(),
            lastViewKey: StartupViewPreferences.loadLastViewKey(uid: uid),
            validListIds: Set(lists.map(\.id)),
            isAuthenticated: container.authSnapshot.status == .authenticated,
            supportsOverview: true
        )
        let nextRoute: WorkspaceRoute = .personal(target.filter)
        let nextPath: [WorkspaceRoute] = target.showOverview ? [] : [nextRoute]
        if horizontalSizeClass == .regular {
            suppressNextRouteSaveKey = (nextRoute != activeRoute) ? nextRoute.storageKey : nil
        } else {
            suppressNextRouteSaveKey = (nextPath != compactPath) ? (nextPath.last?.storageKey ?? "overview") : nil
        }
        pendingStartupSharedListId = target.pendingSharedListId
        activeRoute = nextRoute
        if horizontalSizeClass != .regular {
            compactPath = nextPath
        }
        resolvePendingStartupSharedList()
    }

    private func resolvePendingStartupSharedList() {
        guard routeUid == container.repository.activeUid, let targetId = pendingStartupSharedListId else { return }
        guard container.authSnapshot.status == .authenticated else {
            pendingStartupSharedListId = nil
            return
        }
        if container.sharedListsStore.lists.contains(where: { $0.id == targetId }) {
            pendingStartupSharedListId = nil
            let nextRoute: WorkspaceRoute = .shared(targetId)
            let nextPath: [WorkspaceRoute] = [nextRoute]
            if horizontalSizeClass == .regular {
                suppressNextRouteSaveKey = (nextRoute != activeRoute) ? nextRoute.storageKey : nil
            } else {
                suppressNextRouteSaveKey = (nextPath != compactPath) ? (nextPath.last?.storageKey ?? "overview") : nil
            }
            activeRoute = nextRoute
            if horizontalSizeClass != .regular {
                compactPath = nextPath
            }
        } else if container.sharedListsStore.hasLoadedInventory && !container.sharedListsStore.isLoadingInventory {
            pendingStartupSharedListId = nil
        }
    }

    private func selectRoute(_ route: WorkspaceRoute) {
        suppressNextRouteSaveKey = nil
        pendingStartupSharedListId = nil
        activeRoute = route
        if horizontalSizeClass != .regular {
            compactPath = [route]
        }
        StartupViewPreferences.saveLastViewKey(route.storageKey, uid: container.repository.activeUid)
    }
}

private struct CalendarOffer: View {
    let container: TodoAppContainer
    let uid: String
    let dismiss: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("在系统日历中查看待办", systemImage: "calendar").font(.headline)
            Text("将当前账号所有带日期的未完成待办写入独立日历。需要完全访问权限来更新或移除日程。")
                .font(.subheadline).foregroundStyle(.secondary)
            HStack {
                Button("开启日历联动") {
                    dismiss()
                    Task {
                        guard uid == container.repository.activeUid else { return }
                        await container.calendarSync.setEnabled(true, uid: uid, container: container)
                    }
                }.buttonStyle(.borderedProminent)
                Button("暂不开启") {
                    container.calendarSync.dismissOffer(uid)
                    dismiss()
                }.buttonStyle(.bordered)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding()
        .background(.regularMaterial)
    }
}
