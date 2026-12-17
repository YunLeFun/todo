import SwiftUI
import UIKit

struct JoinSharedListSheet: View {
    @Bindable var store: SharedListsStore
    let initialInput: String
    let onJoined: (_ listId: String) -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var rawInput: String
    @State private var preview: SharedInvitePreview?
    @State private var previewForToken: String?
    @State private var previewForUid: String?
    @State private var previewForSessionId: String?
    @State private var previewRequestSeq: Int = 0
    @State private var isLoadingPreview: Bool = false
    @State private var isJoining: Bool = false
    @State private var errorMessage: String?

    init(
        store: SharedListsStore,
        initialInput: String = "",
        onJoined: @escaping (_ listId: String) -> Void
    ) {
        self.store = store
        self.initialInput = initialInput
        self.onJoined = onJoined
        _rawInput = State(initialValue: initialInput)
    }

    var body: some View {
        let extractedToken = SharedInviteTokenParser.extractToken(from: rawInput)
        let previewMatchesCurrent = preview != nil &&
            extractedToken != nil &&
            previewForToken == extractedToken &&
            previewForUid == store.activeUid &&
            previewForSessionId == store.activeSessionId

        NavigationStack {
            List {
                Section {
                    VStack(spacing: 10) {
                        ZStack {
                            Circle()
                                .fill(TodoColors.accent.opacity(0.14))
                                .frame(width: 52, height: 52)
                            Image(systemName: "link.badge.plus")
                                .font(.title2.weight(.semibold))
                                .foregroundStyle(TodoColors.accent)
                        }

                        Text("加入共享清单")
                            .font(.title3.weight(.bold))

                        Text("粘贴伙伴发来的邀请链接或口令，核验后即可协作")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 4)
                }
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 4, trailing: 16))

                Section("邀请链接或口令") {
                    TextField("https://.../join#token=...", text: $rawInput, axis: .vertical)
                        .lineLimit(2...4)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onChange(of: rawInput) { _, _ in
                            invalidatePreview()
                            errorMessage = nil
                        }
                        .onChange(of: store.activeUid) { _, _ in
                            invalidatePreview()
                        }
                        .onChange(of: store.activeSessionId) { _, _ in
                            invalidatePreview()
                        }

                    HStack(spacing: 10) {
                        Button {
                            if let pasted = UIPasteboard.general.string?.trimmingCharacters(in: .whitespacesAndNewlines),
                               !pasted.isEmpty
                            {
                                rawInput = pasted
                                errorMessage = nil
                                if let token = SharedInviteTokenParser.extractToken(from: pasted) {
                                    Task { await loadPreview(token: token) }
                                }
                            }
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "doc.on.clipboard")
                                Text("从剪贴板粘贴")
                            }
                            .font(.subheadline)
                        }
                        .buttonStyle(.borderless)
                        .foregroundStyle(TodoColors.accent)
                        .disabled(isLoadingPreview || isJoining)

                        Spacer()

                        Button {
                            Task { await loadPreview(token: extractedToken) }
                        } label: {
                            if isLoadingPreview {
                                HStack(spacing: 6) {
                                    ProgressView().controlSize(.small)
                                    Text("核验中…")
                                }
                            } else {
                                HStack(spacing: 5) {
                                    Image(systemName: "magnifyingglass")
                                    Text("核验详情")
                                }
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(extractedToken == nil || isLoadingPreview || isJoining)
                    }
                }

                if previewMatchesCurrent, let preview {
                    Section("邀请详情") {
                        VStack(alignment: .leading, spacing: 12) {
                            HStack(spacing: 12) {
                                SharedMemberAvatarCircle(
                                    displayName: preview.ownerDisplayName ?? "协作者",
                                    uid: preview.listId,
                                    avatarUrl: preview.ownerAvatarUrl,
                                    size: 42
                                )

                                VStack(alignment: .leading, spacing: 3) {
                                    if let owner = preview.ownerDisplayName, !owner.isEmpty {
                                        Text("\(owner) 邀请你加入")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                    Text(preview.listTitle)
                                        .font(.headline.weight(.semibold))
                                        .lineLimit(2)
                                }
                            }

                            HStack(spacing: 8) {
                                Text("成员 \(preview.memberCount)/\(preview.maxMembers)")
                                    .font(.caption.weight(.medium))
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(TodoColors.accent.opacity(0.12), in: Capsule())
                                    .foregroundStyle(TodoColors.accent)

                                Text(SharedPresentationFormatter.formatExpiryDetail(preview.expiresAt))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }

                            Button {
                                Task { await join(token: extractedToken) }
                            } label: {
                                HStack(spacing: 6) {
                                    if isJoining {
                                        ProgressView()
                                            .controlSize(.small)
                                            .tint(.white)
                                    } else {
                                        Image(systemName: preview.alreadyMember ? "arrow.right.circle.fill" : "checkmark.circle.fill")
                                    }
                                    Text(
                                        isJoining
                                            ? "加入中…"
                                            : (preview.alreadyMember ? "进入共享清单" : "确认加入共享清单")
                                    )
                                    .fontWeight(.semibold)
                                }
                                .foregroundStyle(.white)
                                .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(TodoColors.accent)
                            .controlSize(.large)
                            .disabled(isJoining || !previewMatchesCurrent)
                        }
                        .padding(.vertical, 4)
                    }
                }

                if let errorMessage {
                    Section {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(TodoColors.overdueRed)
                            Text(errorMessage)
                                .font(.caption)
                                .foregroundStyle(TodoColors.overdueRed)
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("加入共享清单")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .task(id: initialInput) {
                if preview == nil, let token = SharedInviteTokenParser.extractToken(from: rawInput) {
                    await loadPreview(token: token)
                }
            }
        }
    }

    private func invalidatePreview() {
        previewRequestSeq += 1
        preview = nil
        previewForToken = nil
        previewForUid = nil
        previewForSessionId = nil
        isLoadingPreview = false
    }

    private func loadPreview(token: String?) async {
        guard let token else {
            errorMessage = "未识别到有效的邀请 Token（请确保包含 #token=...）"
            return
        }
        let startUid = store.activeUid
        let startSessionId = store.activeSessionId
        previewRequestSeq += 1
        let reqSeq = previewRequestSeq
        isLoadingPreview = true
        errorMessage = nil
        defer {
            if previewRequestSeq == reqSeq {
                isLoadingPreview = false
            }
        }
        do {
            let fetched = try await store.previewInvite(token: token)
            guard previewRequestSeq == reqSeq,
                  SharedInviteTokenParser.extractToken(from: rawInput) == token,
                  store.activeUid == startUid,
                  store.activeSessionId == startSessionId
            else { return }
            preview = fetched
            previewForToken = token
            previewForUid = startUid
            previewForSessionId = startSessionId
        } catch {
            if previewRequestSeq == reqSeq,
               store.activeUid == startUid,
               store.activeSessionId == startSessionId
            {
                errorMessage = error.localizedDescription
            }
        }
    }

    private func join(token: String?) async {
        guard let token,
              let uid = store.activeUid,
              preview != nil,
              previewForToken == token,
              previewForUid == uid,
              previewForSessionId == store.activeSessionId
        else { return }
        let sessionId = store.activeSessionId
        isJoining = true
        errorMessage = nil
        defer { isJoining = false }
        do {
            let result = try await store.joinInvite(
                token: token,
                expectedUid: uid,
                expectedSessionId: sessionId
            )
            onJoined(result.list.id)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
