import SwiftUI

struct SharedListView: View {
    let listId: String
    @Bindable var store: SharedListsStore
    let showSidebarTrigger: Bool
    let onOpenOverview: () -> Void
    let onOpenAccountSheet: () -> Void
    var onOpenSharedHelp: () -> Void = {}
    var showQuickCopyInviteBanner: Bool = false
    var onDismissQuickCopyInviteBanner: () -> Void = {}

    @State private var quickAddTitle: String = ""
    @State private var isSubmittingQuickAdd: Bool = false
    @State private var pendingQuickAdd: PendingQuickAdd?
    @State private var selectedTaskForDetail: SharedTaskRecord?
    @State private var isManageSheetPresented: Bool = false
    @State private var showCompleted: Bool = true
    @State private var localActionError: String?

    private struct PendingQuickAdd: Equatable {
        let listId: String
        let title: String
        let taskId: String
        let mutationId: String
        let uid: String
        let sessionId: String?
    }

    var body: some View {
        let summary = store.lists.first(where: { $0.id == listId })
        let snapshot = store.snapshotsByListId[listId]
        let isLoading = store.loadingSnapshotIds.contains(listId) && snapshot == nil
        let tasks = (snapshot?.tasks ?? []).filter { $0.deletedAt == nil && $0.value != nil }
        let activeTasks = tasks.filter { $0.value?.isCompleted == false }
        let completedTasks = tasks.filter { $0.value?.isCompleted == true }
        let membersByUid = Dictionary(
            (snapshot?.members ?? []).map { ($0.uid, $0) },
            uniquingKeysWith: { _, latest in latest }
        )

        Group {
            if isLoading {
                VStack(spacing: 12) {
                    ProgressView()
                    Text("正在加载共享清单…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if snapshot == nil {
                ContentUnavailableView {
                    Label("暂无共享清单数据", systemImage: "person.2.slash")
                } description: {
                    Text(store.lastErrorMessage ?? "请下拉或点击重试加载共享清单。")
                } actions: {
                    Button("重新加载") {
                        Task { await store.refreshSnapshot(listId: listId, force: true) }
                    }
                    .buttonStyle(.borderedProminent)
                }
            } else {
                List {
                    if let snapshot {
                        Section {
                            headerCard(snapshot: snapshot, summary: summary)
                                .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
                                .listRowBackground(Color.clear)
                        }
                    }

                    if showQuickCopyInviteBanner {
                        Section {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(alignment: .top, spacing: 8) {
                                    Text("已从个人清单复制创建，原个人清单保持不变，两份清单各自更新")
                                        .font(.caption)
                                        .foregroundStyle(.primary)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                    Button {
                                        onDismissQuickCopyInviteBanner()
                                    } label: {
                                        Image(systemName: "xmark")
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(.secondary)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("关闭提示")
                                }
                                Button {
                                    onDismissQuickCopyInviteBanner()
                                    isManageSheetPresented = true
                                } label: {
                                    Label("邀请成员", systemImage: "person.badge.plus")
                                        .font(.caption.weight(.semibold))
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                            }
                            .padding(.vertical, 4)
                        }
                    }

                    Section {
                        HStack(spacing: 10) {
                            Image(systemName: "plus.circle.fill")
                                .foregroundStyle(TodoColors.inboxTeal)
                                .font(.title3)
                            TextField("添加共享待办…", text: $quickAddTitle)
                                .submitLabel(.done)
                                .disabled(isSubmittingQuickAdd)
                                .onSubmit {
                                    Task { await submitQuickAdd() }
                                }
                            if !quickAddTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                Button {
                                    Task { await submitQuickAdd() }
                                } label: {
                                    if isSubmittingQuickAdd {
                                        ProgressView().controlSize(.small)
                                    } else {
                                        Text("添加")
                                            .fontWeight(.semibold)
                                    }
                                }
                                .disabled(isSubmittingQuickAdd)
                            }
                        }
                    }

                    if activeTasks.isEmpty && completedTasks.isEmpty {
                        Section {
                            VStack(spacing: 10) {
                                Image(systemName: "checklist")
                                    .font(.largeTitle)
                                    .foregroundStyle(.tertiary)
                                Text("共享清单已就绪")
                                    .font(.subheadline.weight(.medium))
                                Text("① 在上方输入框添加待办 · ② 点击「分享」复制链接给伙伴 · ③ 对方打开链接加入即可一起记录和勾选。")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .multilineTextAlignment(.center)
                                Button {
                                    isManageSheetPresented = true
                                } label: {
                                    Label("生成邀请链接", systemImage: "link.badge.plus")
                                        .font(.caption.weight(.semibold))
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 20)
                        }
                    } else {
                        Section("待办（\(activeTasks.count)）") {
                            ForEach(activeTasks) { task in
                                SharedTaskRow(
                                    task: task,
                                    membersByUid: membersByUid,
                                    onToggleComplete: {
                                        Task { await toggleComplete(task) }
                                    },
                                    onToggleImportant: {
                                        Task { await toggleImportant(task) }
                                    },
                                    onSelect: {
                                        selectedTaskForDetail = task
                                    }
                                )
                            }
                        }

                        if !completedTasks.isEmpty {
                            Section {
                                DisclosureGroup(isExpanded: $showCompleted) {
                                    ForEach(completedTasks) { task in
                                        SharedTaskRow(
                                            task: task,
                                            membersByUid: membersByUid,
                                            onToggleComplete: {
                                                Task { await toggleComplete(task) }
                                            },
                                            onToggleImportant: {
                                                Task { await toggleImportant(task) }
                                            },
                                            onSelect: {
                                                selectedTaskForDetail = task
                                            }
                                        )
                                    }
                                } label: {
                                    Text("已完成（\(completedTasks.count)）")
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
                .listStyle(.insetGrouped)
                .refreshable {
                    await store.refreshSnapshot(listId: listId)
                }
            }
        }
        .navigationTitle(snapshot?.list.title ?? summary?.title ?? "共享清单")
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    Task { await store.refreshSnapshot(listId: listId) }
                } label: {
                    if store.loadingSnapshotIds.contains(listId) {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.clockwise")
                    }
                }
                .accessibilityLabel("刷新共享清单")

                Button {
                    isManageSheetPresented = true
                } label: {
                    Image(systemName: "person.2.badge.gearshape")
                }
                .accessibilityLabel("成员与邀请管理")

                Button {
                    onOpenSharedHelp()
                } label: {
                    Image(systemName: "questionmark.circle")
                }
                .accessibilityLabel("共享清单使用指南")
            }

            if showSidebarTrigger {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        onOpenOverview()
                    } label: {
                        Image(systemName: "sidebar.left")
                    }
                }
            }
        }
        .task(id: listId) {
            quickAddTitle = ""
            pendingQuickAdd = nil
            selectedTaskForDetail = nil
            isManageSheetPresented = false
            localActionError = nil
            await store.refreshSnapshot(listId: listId)
        }
        .onChange(of: store.activeUid) { _, _ in
            quickAddTitle = ""
            pendingQuickAdd = nil
            selectedTaskForDetail = nil
            isManageSheetPresented = false
            localActionError = nil
        }
        .onChange(of: store.activeSessionId) { _, _ in
            quickAddTitle = ""
            pendingQuickAdd = nil
            selectedTaskForDetail = nil
            isManageSheetPresented = false
            localActionError = nil
        }
        .sheet(item: $selectedTaskForDetail) { task in
            if let snapshot = store.snapshotsByListId[listId] {
                let latest = snapshot.tasks.first(where: { $0.id == task.id }) ?? task
                SharedTaskDetailSheet(
                    listId: listId,
                    initialTask: latest,
                    snapshot: snapshot,
                    store: store,
                    onDeleted: {
                        selectedTaskForDetail = nil
                    }
                )
            }
        }
        .sheet(isPresented: $isManageSheetPresented) {
            if let snapshot = store.snapshotsByListId[listId] {
                ShareManageSheet(
                    listId: listId,
                    snapshot: snapshot,
                    store: store,
                    onDissolvedOrLeft: {
                        isManageSheetPresented = false
                    }
                )
            }
        }
        .alert("操作失败", isPresented: Binding(
            get: { localActionError != nil || store.lastErrorMessage != nil },
            set: {
                if !$0 {
                    localActionError = nil
                    store.clearError()
                }
            }
        )) {
            Button("确定", role: .cancel) {
                localActionError = nil
                store.clearError()
            }
        } message: {
            Text(localActionError ?? store.lastErrorMessage ?? "")
        }
    }

    @ViewBuilder
    private func headerCard(snapshot: SharedListSnapshot, summary: SharedListSummary?) -> some View {
        let activeMembers = snapshot.members.filter(\.active)
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(snapshot.list.role == .owner ? "拥有者" : "协作者")
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(
                            (snapshot.list.role == .owner ? TodoColors.accent : TodoColors.inboxTeal).opacity(0.14),
                            in: Capsule()
                        )
                        .foregroundStyle(snapshot.list.role == .owner ? TodoColors.accent : TodoColors.inboxTeal)

                    Text("\(activeMembers.count) 位成员")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                Text("项目共享仅包含基础待办属性，不同步至个人提醒与本地备份")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            Spacer()

            Button {
                isManageSheetPresented = true
            } label: {
                Label("共享", systemImage: "square.and.arrow.up")
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
    }

    private func submitQuickAdd() async {
        let trimmed = quickAddTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let uid = store.activeUid else { return }

        let sessionId = store.activeSessionId
        let candidate: PendingQuickAdd
        if let existing = pendingQuickAdd,
           existing.listId == listId,
           existing.title == trimmed,
           existing.uid == uid,
           existing.sessionId == sessionId
        {
            candidate = existing
        } else {
            candidate = PendingQuickAdd(
                listId: listId,
                title: trimmed,
                taskId: UUID().uuidString.lowercased(),
                mutationId: UUID().uuidString.lowercased(),
                uid: uid,
                sessionId: sessionId
            )
            pendingQuickAdd = candidate
        }

        let value = SharedTaskValue(
            title: String(trimmed.prefix(500)),
            status: "notStarted",
            importance: "normal",
            body: nil,
            dueDateTime: nil,
            checklistItems: nil,
            linkedResources: nil,
            assigneeUid: nil
        )
        if SharedCopyProjection.exceedsPayloadLimit(value) {
            localActionError = "待办内容超过 32 KB 上限"
            return
        }

        isSubmittingQuickAdd = true
        defer { isSubmittingQuickAdd = false }

        do {
            _ = try await store.mutateTask(
                listId: listId,
                taskId: candidate.taskId,
                expectedVersion: 0,
                value: value,
                mutationId: candidate.mutationId
            )
            if pendingQuickAdd == candidate {
                pendingQuickAdd = nil
                quickAddTitle = ""
            }
        } catch {
            localActionError = error.localizedDescription
        }
    }

    private func toggleComplete(_ task: SharedTaskRecord) async {
        guard var val = task.value else { return }
        let willComplete = !val.isCompleted
        val.status = willComplete ? "completed" : "notStarted"
        if willComplete {
            TodoFeedbackEngine.shared.playTaskCompleted()
        } else {
            TodoFeedbackEngine.shared.playTaskUncompleted()
        }
        do {
            _ = try await store.mutateTask(
                listId: listId,
                taskId: task.id,
                expectedVersion: task.version,
                value: val,
                allowVersionConflictQuickRetry: true
            )
        } catch {
            localActionError = error.localizedDescription
        }
    }

    private func toggleImportant(_ task: SharedTaskRecord) async {
        guard var val = task.value else { return }
        val.importance = val.isImportant ? "normal" : "high"
        do {
            _ = try await store.mutateTask(
                listId: listId,
                taskId: task.id,
                expectedVersion: task.version,
                value: val
            )
        } catch {
            localActionError = error.localizedDescription
        }
    }
}

private struct SharedTaskRow: View {
    let task: SharedTaskRecord
    let membersByUid: [String: SharedListMember]
    let onToggleComplete: () -> Void
    let onToggleImportant: () -> Void
    let onSelect: () -> Void

    var body: some View {
        let value = task.value
        let isCompleted = value?.isCompleted ?? false
        let isImportant = value?.isImportant ?? false
        let checklistTotal = value?.checklistItems?.count ?? 0
        let checklistDone = value?.checklistItems?.filter(\.isChecked).count ?? 0
        let assigneeName = value?.assigneeUid.flatMap { uid in
            let name = membersByUid[uid]?.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
            return (name?.isEmpty == false ? name : nil) ?? String(uid.prefix(8))
        }
        let actorUid = isCompleted ? (task.completedByUid ?? task.updatedByUid) : task.updatedByUid
        let actorName = membersByUid[actorUid]?.displayName ?? String(actorUid.prefix(8))

        HStack(spacing: 12) {
            Button(action: onToggleComplete) {
                Image(systemName: isCompleted ? "checkmark.circle.fill" : "circle")
                    .font(.title3)
                    .foregroundStyle(isCompleted ? TodoColors.todayGreen : .secondary)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button(action: onSelect) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(value?.title ?? "")
                        .font(.body)
                        .strikethrough(isCompleted)
                        .foregroundStyle(isCompleted ? .secondary : .primary)
                        .lineLimit(2)

                    HStack(spacing: 8) {
                        if let assigneeName {
                            Label(assigneeName, systemImage: "person.fill")
                                .font(.caption2)
                                .foregroundStyle(TodoColors.accent)
                        }
                        if let dueKey = value?.dueDateKey {
                            Label(dueKey, systemImage: "calendar")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        if checklistTotal > 0 {
                            Label("\(checklistDone)/\(checklistTotal)", systemImage: "checklist")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        if let note = value?.body?.content, !note.isEmpty {
                            Image(systemName: "note.text")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        Text(isCompleted ? "\(actorName) 完成" : "\(actorName) 更新")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button(action: onToggleImportant) {
                Image(systemName: isImportant ? "star.fill" : "star")
                    .foregroundStyle(isImportant ? TodoColors.importantAmber : .secondary)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(.vertical, 2)
    }
}
