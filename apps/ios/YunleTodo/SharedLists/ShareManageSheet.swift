import SwiftUI
import UIKit

struct ShareManageSheet: View {
    let listId: String
    let snapshot: SharedListSnapshot
    @Bindable var store: SharedListsStore
    let onDissolvedOrLeft: () -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var renameText: String
    @State private var isEditingTitle: Bool = false
    @FocusState private var isRenameFieldFocused: Bool

    @State private var expiresInHours: Int = 24 * 7
    @State private var maxUses: Int = 20
    @State private var showInviteOptions: Bool = false
    @State private var latestCreatedUrl: String?
    @State private var lastCreatedRuleLabel: String = "7 天有效 · 限 20 人"
    @State private var copiedBanner: Bool = false
    @State private var copyResetTask: Task<Void, Never>?

    @State private var isBusy: Bool = false
    @State private var isCreatingInvite: Bool = false
    @State private var isConfirmingDissolve: Bool = false
    @State private var isConfirmingLeave: Bool = false
    @State private var memberPendingRemoval: SharedListMember?
    @State private var errorMessage: String?

    init(
        listId: String,
        snapshot: SharedListSnapshot,
        store: SharedListsStore,
        onDissolvedOrLeft: @escaping () -> Void
    ) {
        self.listId = listId
        self.snapshot = snapshot
        self.store = store
        self.onDissolvedOrLeft = onDissolvedOrLeft
        _renameText = State(initialValue: snapshot.list.title)
    }

    private var expiryShortLabel: String {
        switch expiresInHours {
        case 24: return "24 小时"
        case 24 * 30: return "30 天"
        default: return "7 天"
        }
    }

    private var currentRuleLabel: String {
        "\(expiryShortLabel)有效 · 限 \(maxUses) 人"
    }

    var body: some View {
        let currentSnapshot = store.snapshotsByListId[listId] ?? snapshot
        let isOwner = currentSnapshot.list.role == .owner
        let activeMembers = currentSnapshot.members.filter(\.active)
        let invites = store.invitesByListId[listId] ?? []

        NavigationStack {
            List {
                heroSection(
                    snapshot: currentSnapshot,
                    isOwner: isOwner,
                    activeMembers: activeMembers
                )

                if isOwner {
                    inviteSection(snapshot: currentSnapshot)

                    if store.loadingInviteIds.contains(listId) || !invites.isEmpty {
                        activeInvitesSection(invites: invites)
                    }
                }

                membersSection(activeMembers: activeMembers, isOwner: isOwner)

                dangerSection(isOwner: isOwner, listTitle: currentSnapshot.list.title)
            }
            .listStyle(.insetGrouped)
            .navigationTitle("成员与共享")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                        .fontWeight(.semibold)
                }
            }
            .task(id: listId) {
                if currentSnapshot.list.role == .owner {
                    await store.loadInvites(listId: listId)
                }
            }
            .onDisappear {
                copyResetTask?.cancel()
                copyResetTask = nil
            }
            .confirmationDialog(
                "确认解散「\(currentSnapshot.list.title)」？",
                isPresented: $isConfirmingDissolve,
                titleVisibility: .visible
            ) {
                Button("解散共享清单", role: .destructive) {
                    Task { await dissolveList() }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("解散后所有成员将无法访问该清单，其中的共享待办将被永久删除。")
            }
            .confirmationDialog(
                "确认退出「\(currentSnapshot.list.title)」？",
                isPresented: $isConfirmingLeave,
                titleVisibility: .visible
            ) {
                Button("退出共享清单", role: .destructive) {
                    Task { await leaveList() }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("退出后你将无法继续查看或编辑该清单，需要重新受邀才能加入。")
            }
            .confirmationDialog(
                "移除成员「\(memberPendingRemoval.map(memberDisplayName) ?? "")」？",
                isPresented: Binding(
                    get: { memberPendingRemoval != nil },
                    set: { if !$0 { memberPendingRemoval = nil } }
                ),
                titleVisibility: .visible
            ) {
                if let target = memberPendingRemoval {
                    Button("移除成员", role: .destructive) {
                        memberPendingRemoval = nil
                        Task { await removeMember(target.uid) }
                    }
                }
                Button("取消", role: .cancel) { memberPendingRemoval = nil }
            } message: {
                Text("移除后对方将立即失去该共享清单的访问权限。")
            }
            .alert("操作失败", isPresented: Binding(
                get: { errorMessage != nil },
                set: { if !$0 { errorMessage = nil } }
            )) {
                Button("确定", role: .cancel) { errorMessage = nil }
            } message: {
                Text(errorMessage ?? "")
            }
        }
    }

    @ViewBuilder
    private func heroSection(
        snapshot: SharedListSnapshot,
        isOwner: Bool,
        activeMembers: [SharedListMember]
    ) -> some View {
        Section {
            VStack(spacing: 12) {
                avatarCluster(activeMembers: activeMembers, isOwner: isOwner)

                if isOwner && isEditingTitle {
                    VStack(spacing: 10) {
                        TextField("输入共享清单名称", text: $renameText)
                            .font(.headline)
                            .multilineTextAlignment(.center)
                            .focused($isRenameFieldFocused)
                            .submitLabel(.done)
                            .onSubmit {
                                Task { await renameList() }
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            .background(
                                Color(uiColor: .secondarySystemGroupedBackground),
                                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                            )

                        HStack(spacing: 10) {
                            Button("取消") {
                                withAnimation(.snappy) {
                                    renameText = snapshot.list.title
                                    isEditingTitle = false
                                    isRenameFieldFocused = false
                                }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)

                            Button {
                                Task { await renameList() }
                            } label: {
                                Text(isBusy ? "保存中…" : "保存名称")
                                    .fontWeight(.semibold)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(TodoColors.accent)
                            .controlSize(.small)
                            .disabled(isBusy || renameText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }
                    }
                    .padding(.horizontal, 12)
                } else {
                    HStack(spacing: 6) {
                        Text(snapshot.list.title)
                            .font(.title2.weight(.bold))
                            .multilineTextAlignment(.center)
                            .lineLimit(2)

                        if isOwner {
                            Button {
                                renameText = snapshot.list.title
                                withAnimation(.snappy) {
                                    isEditingTitle = true
                                }
                                isRenameFieldFocused = true
                            } label: {
                                Image(systemName: "pencil.circle.fill")
                                    .font(.title3)
                                    .symbolRenderingMode(.hierarchical)
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("重命名共享清单")
                        }
                    }
                }

                VStack(spacing: 4) {
                    HStack(spacing: 8) {
                        Text(isOwner ? "拥有者" : "协作者")
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 3)
                            .background(
                                (isOwner ? TodoColors.accent : TodoColors.inboxTeal).opacity(0.14),
                                in: Capsule()
                            )
                            .foregroundStyle(isOwner ? TodoColors.accent : TodoColors.inboxTeal)

                        Text("\(activeMembers.count) 位成员")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }

                    if isOwner && activeMembers.count == 1 {
                        Text("生成链接发给伙伴，即可一起记录与推进待办")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 6)
        }
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
    }

    @ViewBuilder
    private func avatarCluster(activeMembers: [SharedListMember], isOwner: Bool) -> some View {
        let visibleMembers = Array(activeMembers.prefix(4))
        let extraCount = max(0, activeMembers.count - visibleMembers.count)

        HStack(spacing: -12) {
            ForEach(visibleMembers) { member in
                SharedMemberAvatarCircle(
                    displayName: memberDisplayName(member),
                    uid: member.uid,
                    size: 48
                )
                .overlay(
                    Circle()
                        .stroke(Color(uiColor: .systemGroupedBackground), lineWidth: 3)
                )
            }

            if extraCount > 0 {
                ZStack {
                    Circle()
                        .fill(Color(uiColor: .secondarySystemGroupedBackground))
                        .frame(width: 48, height: 48)
                    Text("+\(extraCount)")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
                .overlay(
                    Circle()
                        .stroke(Color(uiColor: .systemGroupedBackground), lineWidth: 3)
                )
            } else if isOwner && activeMembers.count == 1 {
                Button {
                    Task { await createInvite() }
                } label: {
                    ZStack {
                        Circle()
                            .fill(Color(uiColor: .secondarySystemGroupedBackground))
                            .frame(width: 48, height: 48)
                        Circle()
                            .strokeBorder(
                                TodoColors.accent.opacity(0.45),
                                style: StrokeStyle(lineWidth: 1.5, dash: [4, 3])
                            )
                            .frame(width: 48, height: 48)
                        Image(systemName: "plus")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(TodoColors.accent)
                    }
                    .overlay(
                        Circle()
                            .stroke(Color(uiColor: .systemGroupedBackground), lineWidth: 3)
                    )
                }
                .buttonStyle(.plain)
                .disabled(isBusy || isCreatingInvite)
                .accessibilityLabel("快速生成邀请链接")
            }
        }
    }

    @ViewBuilder
    private func inviteSection(snapshot: SharedListSnapshot) -> some View {
        Section {
            Button {
                Task { await createInvite() }
            } label: {
                HStack(spacing: 7) {
                    if isCreatingInvite {
                        ProgressView()
                            .controlSize(.small)
                            .tint(.white)
                    } else {
                        Image(systemName: "link.badge.plus")
                            .font(.body.weight(.semibold))
                    }
                    Text(isCreatingInvite ? "正在生成邀请链接…" : "生成邀请链接")
                        .font(.subheadline.weight(.semibold))
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 2)
            }
            .buttonStyle(.borderedProminent)
            .tint(TodoColors.accent)
            .controlSize(.large)
            .disabled(isBusy || isCreatingInvite)
            .listRowInsets(EdgeInsets(top: 12, leading: 14, bottom: 10, trailing: 14))

            DisclosureGroup(isExpanded: $showInviteOptions) {
                Picker("有效期", selection: $expiresInHours) {
                    Text("24 小时").tag(24)
                    Text("7 天").tag(24 * 7)
                    Text("30 天").tag(24 * 30)
                }
                Picker("可用人数", selection: $maxUses) {
                    Text("1 次").tag(1)
                    Text("5 次").tag(5)
                    Text("20 次").tag(20)
                    Text("50 次").tag(50)
                }
            } label: {
                HStack {
                    Text("链接规则")
                        .font(.subheadline)
                    Spacer()
                    Text(currentRuleLabel)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            if let latestCreatedUrl, let shareUrl = URL(string: latestCreatedUrl) {
                inviteTicketCard(
                    urlString: latestCreatedUrl,
                    shareUrl: shareUrl,
                    listTitle: snapshot.list.title
                )
                .listRowInsets(EdgeInsets(top: 10, leading: 14, bottom: 12, trailing: 14))
            }
        } header: {
            Text("邀请协作者")
        } footer: {
            Text("收到链接的伙伴登录云待办后即可加入清单，可随时在下方撤销。")
        }
    }

    @ViewBuilder
    private func inviteTicketCard(urlString: String, shareUrl: URL, listTitle: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "checkmark.seal.fill")
                    .font(.caption)
                    .foregroundStyle(TodoColors.todayGreen)
                Text("邀请链接已就绪")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.primary)
                Spacer()
                Text(lastCreatedRuleLabel)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(TodoColors.accent)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(TodoColors.accent.opacity(0.12), in: Capsule())
            }

            Button {
                copyInviteLink(urlString)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "link")
                        .font(.caption)
                        .foregroundStyle(TodoColors.accent)
                    Text(SharedPresentationFormatter.compactInviteURL(urlString))
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: 4)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(
                    Color(uiColor: .secondarySystemGroupedBackground),
                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                )
            }
            .buttonStyle(.plain)
            .accessibilityLabel("复制邀请链接")

            HStack(spacing: 10) {
                Button {
                    copyInviteLink(urlString)
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: copiedBanner ? "checkmark" : "doc.on.doc")
                        Text(copiedBanner ? "已复制" : "复制链接")
                    }
                    .font(.subheadline.weight(.medium))
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .tint(copiedBanner ? TodoColors.todayGreen : TodoColors.accent)
                .controlSize(.regular)

                ShareLink(
                    item: shareUrl,
                    subject: Text("加入共享清单「\(listTitle)」"),
                    message: Text("邀请你一起协作「\(listTitle)」：")
                ) {
                    HStack(spacing: 5) {
                        Image(systemName: "square.and.arrow.up")
                        Text("分享")
                    }
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(TodoColors.accent)
                .controlSize(.regular)
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(TodoColors.accent.opacity(0.08))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(TodoColors.accent.opacity(0.2), lineWidth: 1)
        )
    }

    @ViewBuilder
    private func activeInvitesSection(invites: [SharedInviteSummary]) -> some View {
        Section("有效邀请链接（\(invites.count)）") {
            if store.loadingInviteIds.contains(listId) && invites.isEmpty {
                HStack(spacing: 10) {
                    ProgressView()
                        .controlSize(.small)
                    Text("正在同步有效邀请…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            } else {
                ForEach(invites) { invite in
                    HStack(spacing: 12) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(TodoColors.accent.opacity(0.12))
                                .frame(width: 32, height: 32)
                            Image(systemName: "link")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(TodoColors.accent)
                        }

                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Text("已用 \(invite.useCount)/\(invite.maxUses) 次")
                                    .font(.subheadline.weight(.medium))
                                Spacer(minLength: 0)
                            }
                            ProgressView(
                                value: Double(min(invite.useCount, max(1, invite.maxUses))),
                                total: Double(max(1, invite.maxUses))
                            )
                            .tint(TodoColors.accent)

                            Text(SharedPresentationFormatter.formatExpiryDetail(invite.expiresAt))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }

                        Button("撤销", role: .destructive) {
                            Task { await revokeInvite(invite.id) }
                        }
                        .buttonStyle(.borderless)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(TodoColors.overdueRed)
                        .disabled(isBusy)
                    }
                    .padding(.vertical, 2)
                    .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                        Button("撤销", role: .destructive) {
                            Task { await revokeInvite(invite.id) }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func membersSection(activeMembers: [SharedListMember], isOwner: Bool) -> some View {
        Section("成员（\(activeMembers.count)）") {
            ForEach(activeMembers) { member in
                let displayName = memberDisplayName(member)
                HStack(spacing: 12) {
                    SharedMemberAvatarCircle(
                        displayName: displayName,
                        uid: member.uid,
                        size: 36
                    )

                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(displayName)
                                .font(.subheadline.weight(.medium))
                                .lineLimit(1)
                            if member.uid == store.activeUid {
                                Text("我")
                                    .font(.caption2.weight(.semibold))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1.5)
                                    .background(TodoColors.accent.opacity(0.12), in: Capsule())
                                    .foregroundStyle(TodoColors.accent)
                            }
                        }

                        Text(member.role == .owner ? "拥有者 · 可管理成员与邀请" : "协作者 · 可共同增改与完成待办")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }

                    Spacer()

                    if isOwner && member.role != .owner && member.uid != store.activeUid {
                        Button("移除", role: .destructive) {
                            memberPendingRemoval = member
                        }
                        .buttonStyle(.borderless)
                        .font(.subheadline)
                        .foregroundStyle(TodoColors.overdueRed)
                        .disabled(isBusy)
                    }
                }
                .padding(.vertical, 2)
                .swipeActions(edge: .trailing) {
                    if isOwner && member.role != .owner && member.uid != store.activeUid {
                        Button("移除", role: .destructive) {
                            memberPendingRemoval = member
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func dangerSection(isOwner: Bool, listTitle: String) -> some View {
        Section {
            if isOwner {
                Button(role: .destructive) {
                    isConfirmingDissolve = true
                } label: {
                    Text("解散共享清单")
                        .font(.subheadline.weight(.medium))
                        .frame(maxWidth: .infinity)
                }
                .disabled(isBusy)
            } else {
                Button(role: .destructive) {
                    isConfirmingLeave = true
                } label: {
                    Text("退出共享清单")
                        .font(.subheadline.weight(.medium))
                        .frame(maxWidth: .infinity)
                }
                .disabled(isBusy)
            }
        } footer: {
            Text(
                isOwner
                    ? "解散「\(listTitle)」后，所有成员都将无法访问且共享待办会被永久删除。"
                    : "退出「\(listTitle)」后，你将不再接收或看到该共享清单的更新。"
            )
        }
    }

    private func memberDisplayName(_ member: SharedListMember) -> String {
        let name = member.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (name?.isEmpty == false ? name : nil) ?? String(member.uid.prefix(8))
    }

    private func copyInviteLink(_ urlString: String) {
        UIPasteboard.general.string = urlString
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        withAnimation(.snappy) {
            copiedBanner = true
        }
        copyResetTask?.cancel()
        copyResetTask = Task {
            try? await Task.sleep(for: .seconds(2.5))
            guard !Task.isCancelled else { return }
            withAnimation(.snappy) {
                copiedBanner = false
            }
        }
    }

    private func renameList() async {
        let trimmed = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isBusy = true
        defer { isBusy = false }
        do {
            _ = try await store.renameSharedList(listId: listId, title: trimmed)
            withAnimation(.snappy) {
                isEditingTitle = false
                isRenameFieldFocused = false
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func createInvite() async {
        isCreatingInvite = true
        defer { isCreatingInvite = false }
        do {
            let capturedRule = currentRuleLabel
            let created = try await store.createInvite(
                listId: listId,
                expiresInHours: expiresInHours,
                maxUses: maxUses
            )
            withAnimation(.snappy) {
                latestCreatedUrl = SharedInviteTokenParser.buildInviteShareURL(token: created.token)
                lastCreatedRuleLabel = capturedRule
                copiedBanner = false
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func revokeInvite(_ inviteId: String) async {
        isBusy = true
        defer { isBusy = false }
        do {
            try await store.revokeInvite(listId: listId, inviteId: inviteId)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func removeMember(_ targetUid: String) async {
        isBusy = true
        defer { isBusy = false }
        do {
            try await store.removeMember(listId: listId, targetUid: targetUid)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func dissolveList() async {
        isBusy = true
        defer { isBusy = false }
        do {
            try await store.dissolveSharedList(listId: listId)
            onDissolvedOrLeft()
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func leaveList() async {
        isBusy = true
        defer { isBusy = false }
        do {
            try await store.removeMember(listId: listId, targetUid: "me")
            onDissolvedOrLeft()
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

struct SharedMemberAvatarCircle: View {
    let displayName: String?
    let uid: String
    let size: CGFloat

    var body: some View {
        let color = TodoColors.memberAvatarColor(for: uid, displayName: displayName)
        let initial = SharedPresentationFormatter.avatarInitial(displayName: displayName, uid: uid)

        ZStack {
            Circle()
                .fill(color.opacity(0.16))
                .frame(width: size, height: size)
            Circle()
                .strokeBorder(color.opacity(0.28), lineWidth: 1)
                .frame(width: size, height: size)
            Text(initial)
                .font(.system(size: size * 0.4, weight: .semibold, design: .rounded))
                .foregroundStyle(color)
        }
    }
}
