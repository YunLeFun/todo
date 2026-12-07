import SwiftUI

struct ListsOverviewView: View {
    let snapshot: TodoUiSnapshot
    let syncState: SyncUiState
    let authSnapshot: AuthSnapshot
    @Binding var activeFilter: TodoFilter
    let isSidebarMode: Bool
    let onSelectFilter: (TodoFilter) -> Void
    let onCreateList: (_ title: String, _ group: TodoListGroupRef?) -> Void
    let onRenameList: (_ listId: String, _ newTitle: String) -> Void
    let onAssignListGroup: (_ listId: String, _ group: TodoListGroupRef?) -> Void
    let onDeleteList: (_ listId: String) -> Void
    let onRenameGroup: (_ groupId: String, _ newName: String) -> Void
    let onUngroup: (_ groupId: String) -> Void
    let onOpenAccountSheet: () -> Void
    let onOpenQuickAdd: () -> Void
    let onToggleComplete: (TodoTaskItem) -> Void
    let onToggleImportant: (TodoTaskItem) -> Void
    let onSelectTask: (TodoTaskItem) -> Void

    @State private var searchText: String = ""
    @State private var collapsedGroupIds: Set<String> = []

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

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let today = Date()
        let activeTasks = snapshot.tasks.filter { !$0.value.isCompleted }
        let listTitlesById = Dictionary(uniqueKeysWithValues: snapshot.lists.map { ($0.id, $0.value.title) })
        let trimmedQuery = searchText.trimmingCharacters(in: .whitespacesAndNewlines)

        let groupBuckets = buildGroupBuckets(snapshot.lists)
        let ungroupedLists = snapshot.lists.filter { $0.value.groupId == nil }

        List {
            if !trimmedQuery.isEmpty {
                let matches = snapshot.tasks.filter { task in
                    let titleHit = task.value.title.localizedCaseInsensitiveContains(trimmedQuery)
                    let noteHit = TodoJson.extractPlainTextNote(task.value.body).localizedCaseInsensitiveContains(trimmedQuery)
                    let checklistHit = task.value.checklistItems.contains { $0.displayName.localizedCaseInsensitiveContains(trimmedQuery) }
                    return titleHit || noteHit || checklistHit
                }
                Section("搜索结果（\(matches.count)）") {
                    if matches.isEmpty {
                        Text("未找到与「\(trimmedQuery)」匹配的待办")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(matches) { task in
                            TaskRowView(
                                task: task,
                                listTitle: task.value.listId.flatMap { listTitlesById[$0] },
                                showListChip: true,
                                onToggleComplete: { onToggleComplete(task) },
                                onToggleImportant: { onToggleImportant(task) },
                                onTap: { onSelectTask(task) }
                            )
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
                        title: "我的一天 · 今天",
                        systemImage: "sun.max.fill",
                        tint: TodoColors.accent(for: colorScheme),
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

                ForEach(groupBuckets, id: \.group.id) { bucket in
                    let collapsed = collapsedGroupIds.contains(bucket.group.id)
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
                                    if collapsed {
                                        collapsedGroupIds.remove(bucket.group.id)
                                    } else {
                                        collapsedGroupIds.insert(bucket.group.id)
                                    }
                                }
                            } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: collapsed ? "chevron.right" : "chevron.down")
                                        .font(.caption2.weight(.semibold))
                                    Image(systemName: "folder")
                                    Text(bucket.group.name)
                                }
                                .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)

                            Spacer()

                            Menu {
                                Button("重命名分组", systemImage: "pencil") {
                                    renamingGroup = bucket.group
                                    renameGroupText = bucket.group.name
                                }
                                Button("解散分组", systemImage: "folder.badge.minus", role: .destructive) {
                                    onUngroup(bucket.group.id)
                                }
                            } label: {
                                Image(systemName: "ellipsis.circle")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }

                Section {
                    if snapshot.lists.isEmpty {
                        Button {
                            newListTitle = ""
                            newListGroupId = nil
                            isCreatingList = true
                        } label: {
                            Label("新建第一个清单", systemImage: "plus.circle")
                        }
                    } else {
                        ForEach(ungroupedLists) { list in
                            customListRow(list, activeTasks: activeTasks)
                        }
                    }
                } header: {
                    HStack {
                        Text("清单")
                        Spacer()
                        Button {
                            newListTitle = ""
                            newListGroupId = nil
                            isCreatingList = true
                        } label: {
                            Label("新建清单", systemImage: "plus")
                                .font(.caption.weight(.medium))
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .searchable(text: $searchText, prompt: "搜索待办、备注或子步骤")
        .navigationTitle("云待办")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    onOpenQuickAdd()
                } label: {
                    Image(systemName: "plus.circle.fill")
                }
                .accessibilityLabel("快速添加待办")
            }
        }
        .sheet(isPresented: $isCreatingList) {
            NavigationStack {
                Form {
                    Section("清单名称") {
                        TextField("例如：工作、购物、周末计划", text: $newListTitle)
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
                .navigationTitle("新建清单")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("取消") { isCreatingList = false }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("创建") {
                            let groupRef = groupBuckets.first { $0.group.id == newListGroupId }?.group
                            onCreateList(newListTitle, groupRef)
                            isCreatingList = false
                        }
                        .disabled(newListTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .presentationDetents([.medium])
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
                                        .foregroundStyle(TodoColors.accent(for: colorScheme))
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
                                            .foregroundStyle(TodoColors.accent(for: colorScheme))
                                    }
                                }
                            }
                            .foregroundStyle(.primary)
                        }
                    }

                    Section("或创建新分组") {
                        TextField("输入新分组名称", text: $newGroupNameText)
                        Button("创建并移入") {
                            let trimmed = newGroupNameText.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !trimmed.isEmpty else { return }
                            let ref = TodoListGroupRef(id: UUID().uuidString.lowercased(), name: trimmed)
                            onAssignListGroup(list.id, ref)
                            newGroupNameText = ""
                            groupingList = nil
                        }
                        .disabled(newGroupNameText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
                .navigationTitle("移动「\(list.value.title)」")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { groupingList = nil }
                    }
                }
            }
            .presentationDetents([.medium])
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
        }
        .buttonStyle(.plain)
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
        case .authenticated: return TodoColors.accent(for: colorScheme)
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

    private func smartViewRow(
        filter: TodoFilter,
        title: String,
        systemImage: String,
        tint: Color,
        count: Int
    ) -> some View {
        let isSelected = isSidebarMode && activeFilter == filter
        return Button {
            onSelectFilter(filter)
        } label: {
            HStack(spacing: 12) {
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

                if !isSidebarMode {
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(isSelected ? tint.opacity(0.14) : nil)
    }

    private func customListRow(_ list: TodoListItem, activeTasks: [TodoTaskItem]) -> some View {
        let filter = TodoFilter.customList(list.id)
        let isSelected = isSidebarMode && activeFilter == filter
        let count = activeTasks.filter { $0.value.listId == list.id }.count

        return Button {
            onSelectFilter(filter)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "list.bullet")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(TodoColors.accent(for: colorScheme))
                    .frame(width: 28, height: 28)
                    .background(TodoColors.accent(for: colorScheme).opacity(0.12), in: RoundedRectangle(cornerRadius: 7, style: .continuous))

                Text(list.value.title)
                    .foregroundStyle(.primary)
                    .lineLimit(1)

                Spacer()

                if count > 0 {
                    Text("\(count)")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(.secondary)
                }

                if !isSidebarMode {
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(isSelected ? TodoColors.accent(for: colorScheme).opacity(0.14) : nil)
        .contextMenu {
            Button("重命名", systemImage: "pencil") {
                renamingList = list
                renameListText = list.value.title
            }
            Button("移动分组", systemImage: "folder") {
                newGroupNameText = ""
                groupingList = list
            }
            Divider()
            Button("删除清单", systemImage: "trash", role: .destructive) {
                deletingList = list
            }
        }
    }

    private struct GroupBucket {
        let group: TodoListGroupRef
        let lists: [TodoListItem]
    }

    private func buildGroupBuckets(_ lists: [TodoListItem]) -> [GroupBucket] {
        var order: [String] = []
        var names: [String: String] = [:]
        var grouped: [String: [TodoListItem]] = [:]

        for list in lists {
            guard let gid = list.value.groupId, let gname = list.value.groupName else { continue }
            if grouped[gid] == nil {
                order.append(gid)
                names[gid] = gname
            }
            grouped[gid, default: []].append(list)
        }

        return order.compactMap { gid in
            guard let items = grouped[gid], let name = names[gid] else { return nil }
            return GroupBucket(group: TodoListGroupRef(id: gid, name: name), lists: items)
        }
    }
}
