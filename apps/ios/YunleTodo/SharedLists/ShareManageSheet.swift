import SwiftUI
import UIKit

struct ShareManageSheet: View {
    let listId: String
    let snapshot: SharedListSnapshot
    @Bindable var store: SharedListsStore
    let onDissolvedOrLeft: () -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var renameText: String
    @State private var expiresInHours: Int = 24 * 7
    @State private var maxUses: Int = 20
    @State private var latestCreatedUrl: String?
    @State private var copiedBanner: Bool = false
    @State private var isBusy: Bool = false
    @State private var isConfirmingDissolve: Bool = false
    @State private var isConfirmingLeave: Bool = false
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

    var body: some View {
        let currentSnapshot = store.snapshotsByListId[listId] ?? snapshot
        let isOwner = currentSnapshot.list.role == .owner
        let activeMembers = currentSnapshot.members.filter(\.active)
        let invites = store.invitesByListId[listId] ?? []

        NavigationStack {
            Form {
                if isOwner {
                    Section("清单设置") {
                        HStack {
                            TextField("清单名称", text: $renameText)
                            Button("保存") {
                                Task { await renameList() }
                            }
                            .disabled(isBusy || renameText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }
                    }

                    Section("生成邀请链接") {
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
                        Button {
                            Task { await createInvite() }
                        } label: {
                            Label(isBusy ? "生成中…" : "生成新邀请链接", systemImage: "link.badge.plus")
                        }
                        .disabled(isBusy)

                        if let latestCreatedUrl, let shareUrl = URL(string: latestCreatedUrl) {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(latestCreatedUrl)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .textSelection(.enabled)
                                HStack(spacing: 12) {
                                    Button {
                                        UIPasteboard.general.string = latestCreatedUrl
                                        copiedBanner = true
                                    } label: {
                                        Label(copiedBanner ? "已复制" : "复制链接", systemImage: copiedBanner ? "checkmark" : "doc.on.doc")
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)

                                    ShareLink(item: shareUrl) {
                                        Label("分享", systemImage: "square.and.arrow.up")
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .controlSize(.small)
                                }
                            }
                            .padding(.vertical, 4)
                        }
                    }

                    Section("有效邀请记录（\(invites.count)）") {
                        if store.loadingInviteIds.contains(listId) && invites.isEmpty {
                            ProgressView()
                        } else if invites.isEmpty {
                            Text("暂无有效邀请链接")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        } else {
                            ForEach(invites) { invite in
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("已用 \(invite.useCount)/\(invite.maxUses) 次")
                                            .font(.subheadline)
                                        Text("过期时间：\(invite.expiresAt)")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    Button("撤销", role: .destructive) {
                                        Task { await revokeInvite(invite.id) }
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                }
                            }
                        }
                    }
                }

                Section("成员（\(activeMembers.count)）") {
                    ForEach(activeMembers) { member in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(memberDisplayName(member))
                                    .font(.subheadline)
                                Text(member.role == .owner ? "拥有者" : "协作者")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            if isOwner && member.role != .owner && member.uid != store.activeUid {
                                Button("移除", role: .destructive) {
                                    Task { await removeMember(member.uid) }
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                        }
                    }
                }

                Section {
                    if isOwner {
                        Button("解散共享清单", role: .destructive) {
                            isConfirmingDissolve = true
                        }
                    } else {
                        Button("退出共享清单", role: .destructive) {
                            isConfirmingLeave = true
                        }
                    }
                }
            }
            .navigationTitle("成员与共享")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
            .task(id: listId) {
                if currentSnapshot.list.role == .owner {
                    await store.loadInvites(listId: listId)
                }
            }
            .confirmationDialog("确认解散「\(currentSnapshot.list.title)」？", isPresented: $isConfirmingDissolve, titleVisibility: .visible) {
                Button("解散共享清单", role: .destructive) {
                    Task { await dissolveList() }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("解散后所有成员将无法访问该清单，其中的共享待办将被永久删除。")
            }
            .confirmationDialog("确认退出「\(currentSnapshot.list.title)」？", isPresented: $isConfirmingLeave, titleVisibility: .visible) {
                Button("退出共享清单", role: .destructive) {
                    Task { await leaveList() }
                }
                Button("取消", role: .cancel) {}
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

    private func memberDisplayName(_ member: SharedListMember) -> String {
        let name = member.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let base = (name?.isEmpty == false ? name : nil) ?? String(member.uid.prefix(8))
        return member.uid == store.activeUid ? "\(base)（我）" : base
    }

    private func renameList() async {
        let trimmed = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isBusy = true
        defer { isBusy = false }
        do {
            _ = try await store.renameSharedList(listId: listId, title: trimmed)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func createInvite() async {
        isBusy = true
        defer { isBusy = false }
        do {
            let created = try await store.createInvite(
                listId: listId,
                expiresInHours: expiresInHours,
                maxUses: maxUses
            )
            latestCreatedUrl = SharedInviteTokenParser.buildInviteShareURL(token: created.token)
            copiedBanner = false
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
