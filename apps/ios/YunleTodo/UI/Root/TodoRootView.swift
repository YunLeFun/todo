import SwiftUI

struct TodoRootView: View {
    @Bindable var container: TodoAppContainer
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.colorScheme) private var colorScheme

    @State private var activeFilter: TodoFilter = .today
    @State private var sortMode: TodoSortMode = .default
    @State private var compactPath: [TodoFilter] = [.today]
    @State private var selectedTaskForDetail: TodoTaskItem?
    @State private var isSuggestionsPresented: Bool = false
    @State private var renamingListId: String?
    @State private var renameListText: String = ""
    @State private var deletingListId: String?
    @State private var undoPayload: UndoBannerPayload?
    @State private var undoDismissTask: Task<Void, Never>?

    var body: some View {
        let repo = container.repository
        let snapshot = repo.snapshot
        let syncState = repo.syncState
        let authSnapshot = container.authSnapshot

        Group {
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
                        taskListPane(filter: activeFilter, showSidebarTrigger: false)
                    }
                }
            } else {
                NavigationStack(path: $compactPath) {
                    overviewPane(isSidebar: false)
                        .navigationDestination(for: TodoFilter.self) { filter in
                            taskListPane(filter: filter, showSidebarTrigger: false)
                        }
                }
            }
        }
        .alert("操作失败", isPresented: Binding(
            get: { repo.lastActionError != nil },
            set: { if !$0 { repo.clearActionError() } }
        )) {
            Button("确定", role: .cancel) { repo.clearActionError() }
        } message: {
            Text(repo.lastActionError ?? "")
        }
        .onChange(of: container.pendingDeepLinkTaskId, initial: true) { _, newTaskId in
            guard let newTaskId else { return }
            if let task = repo.getTask(taskId: newTaskId) {
                selectedTaskForDetail = task
            }
            container.pendingDeepLinkTaskId = nil
        }
        .onChange(of: container.requestedFilterKey, initial: true) { _, key in
            guard let key else { return }
            let validIds = Set(snapshot.lists.map(\.id))
            let target = TodoFilter.from(storageKey: key, validListIds: validIds)
            selectFilter(target)
            container.requestedFilterKey = nil
        }
        .onChange(of: snapshot.lists) { _, lists in
            if case let .customList(id) = activeFilter, !lists.contains(where: { $0.id == id }) {
                activeFilter = .all
                compactPath = [.all]
            }
        }
        .onChange(of: snapshot.activeUid) { _, _ in
            undoDismissTask?.cancel()
            undoPayload = nil
            selectedTaskForDetail = nil
            isSuggestionsPresented = false
            renamingListId = nil
            deletingListId = nil
            container.isQuickAddPresented = false
        }
        .sheet(item: $selectedTaskForDetail) { task in
            let sheetUid = repo.activeUid
            let latest = repo.getTask(taskId: task.id) ?? task
            TaskDetailSheet(
                task: latest,
                lists: snapshot.lists,
                onRequestNotificationPermission: {
                    await container.notificationScheduler.requestAuthorizationIfNeeded()
                },
                onSave: { taskId, title, completed, important, listId, dueDateKey, noteText, reminderDateTime, isReminderOn, recurrence, myDayDate, checklistItems, checklistChanges in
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
                        recurrence: recurrence,
                        myDayDate: myDayDate,
                        checklistItems: checklistItems,
                        checklistChanges: checklistChanges
                    )
                    if saved == nil {
                        let msg = repo.lastActionError ?? "保存失败，请检查输入内容"
                        repo.clearActionError()
                        return msg
                    }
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
        .sheet(isPresented: Binding(
            get: { container.storageUnavailableError == nil && container.isAccountSheetPresented },
            set: { container.isAccountSheetPresented = $0 }
        )) {
            AccountSyncSheet(
                authSnapshot: authSnapshot,
                snapshot: snapshot,
                syncState: syncState,
                guestMigratableCount: repo.localGuestMigratableCount(),
                onStartLogin: { switchAccount in
                    await container.startLogin(switchAccount: switchAccount)
                },
                onUpgradeProfileScope: {
                    await container.upgradeProfileScope()
                },
                onRefreshProfileIfNeeded: { force in
                    await container.refreshProfileIfNeeded(force: force)
                },
                onSyncNow: {
                    await container.syncNow()
                },
                onMigrateLocalData: {
                    repo.migrateLocalGuestDataToActiveAccount()
                },
                onExportBackupJson: {
                    repo.exportBackupJson()
                },
                onImportBackupJson: { rawJson, expectedUid, expectedSessionId in
                    try repo.importBackupJson(rawJson, expectedUid: expectedUid, expectedSessionId: expectedSessionId)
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
            let defaultListId: String? = if case let .customList(id) = activeFilter { id } else { nil }
            QuickAddSheet(lists: snapshot.lists, defaultListId: defaultListId) { title, listId, important, dueDateKey, myDayDate, noteText in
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
                return nil
            }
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
        }
        .confirmationDialog(
            "删除这个清单？",
            isPresented: Binding(
                get: { deletingListId != nil },
                set: { if !$0 { deletingListId = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button("删除清单（待办移至收集箱）", role: .destructive) {
                if let id = deletingListId {
                    repo.deleteList(listId: id)
                }
                deletingListId = nil
            }
            Button("取消", role: .cancel) { deletingListId = nil }
        }
        .overlay(alignment: .bottom) {
            if let undoPayload {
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
                        case .status(let taskId, let previousStatus, let spawnedChildId):
                            repo.undoStatusTransition(
                                taskId: taskId,
                                previousStatus: previousStatus,
                                spawnedChildId: spawnedChildId
                            )
                        case .deletedTask(let deleted):
                            repo.restoreDeletedTask(deleted)
                        }
                    }
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(TodoColors.accent(for: colorScheme))
                    Button {
                        undoDismissTask?.cancel()
                        withAnimation { self.undoPayload = nil }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .background(.ultraThickMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .shadow(color: .black.opacity(0.14), radius: 10, y: 4)
                .padding(.horizontal, 16)
                .padding(.bottom, 10)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
    }

    private func overviewPane(isSidebar: Bool) -> some View {
        let repo = container.repository
        return ListsOverviewView(
            snapshot: repo.snapshot,
            syncState: repo.syncState,
            authSnapshot: container.authSnapshot,
            activeFilter: $activeFilter,
            isSidebarMode: isSidebar,
            onSelectFilter: { filter in
                selectFilter(filter)
            },
            onCreateList: { title, group in
                if let created = repo.createList(title: title, group: group) {
                    selectFilter(.customList(created.id))
                }
            },
            onRenameList: { listId, newTitle in
                repo.renameList(listId: listId, title: newTitle)
            },
            onAssignListGroup: { listId, group in
                repo.setListGroup(listId: listId, group: group)
            },
            onDeleteList: { listId in
                repo.deleteList(listId: listId)
            },
            onRenameGroup: { groupId, newName in
                repo.renameListGroup(groupId: groupId, newName: newName)
            },
            onUngroup: { groupId in
                repo.ungroupLists(groupId: groupId)
            },
            onOpenAccountSheet: {
                container.isAccountSheetPresented = true
            },
            onOpenQuickAdd: {
                container.isQuickAddPresented = true
            },
            onToggleComplete: { task in
                toggleCompleteWithUndo(task)
            },
            onToggleImportant: { task in
                repo.toggleTaskImportant(taskId: task.id)
            },
            onSelectTask: { task in
                selectedTaskForDetail = task
            }
        )
    }

    private func taskListPane(filter: TodoFilter, showSidebarTrigger: Bool) -> some View {
        let repo = container.repository
        return TaskListView(
            filter: filter,
            snapshot: repo.snapshot,
            syncState: repo.syncState,
            authSnapshot: container.authSnapshot,
            sortMode: $sortMode,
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
            onQuickAdd: { title, listId, important, dueDateKey, myDayDate in
                repo.createTask(
                    title: title,
                    listId: listId,
                    important: important,
                    dueDateKey: dueDateKey,
                    myDayDate: myDayDate
                ) != nil
            },
            onRenameCustomList: { listId in
                renameListText = repo.snapshot.listTitle(byId: listId) ?? ""
                renamingListId = listId
            },
            onDeleteCustomList: { listId in
                deletingListId = listId
            },
            onMoveTasks: { orderedTasks, fromOffsets, toOffset in
                repo.reorderTasks(orderedTasks: orderedTasks, fromOffsets: fromOffsets, toOffset: toOffset)
            }
        )
    }

    private func toggleCompleteWithUndo(_ task: TodoTaskItem) {
        let uid = container.repository.activeUid
        let prevStatus = task.value.status
        if let outcome = container.repository.toggleTaskCompletedWithOutcome(taskId: task.id) {
            let msg = outcome.task.value.isCompleted ? "已完成「\(task.value.title)」" : "已恢复未完成"
            showUndo(
                UndoBannerPayload(
                    originatingUid: uid,
                    message: msg,
                    restoreAction: .status(
                        taskId: task.id,
                        previousStatus: prevStatus,
                        spawnedChildId: outcome.spawnedNextId
                    )
                )
            )
        }
    }

    private func showUndo(_ payload: UndoBannerPayload) {
        undoDismissTask?.cancel()
        withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
            undoPayload = payload
        }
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

    private func selectFilter(_ filter: TodoFilter) {
        activeFilter = filter
        if horizontalSizeClass != .regular {
            compactPath = [filter]
        }
    }
}
