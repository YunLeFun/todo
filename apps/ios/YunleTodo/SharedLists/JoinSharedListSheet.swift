import SwiftUI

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
            Form {
                Section("粘贴邀请链接或口令") {
                    TextField("https://.../join#token=...", text: $rawInput, axis: .vertical)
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

                    Button {
                        Task { await loadPreview(token: extractedToken) }
                    } label: {
                        if isLoadingPreview {
                            HStack {
                                ProgressView().controlSize(.small)
                                Text("正在核验邀请…")
                            }
                        } else {
                            Label("核验邀请详情", systemImage: "magnifyingglass")
                        }
                    }
                    .disabled(extractedToken == nil || isLoadingPreview || isJoining)
                }

                if previewMatchesCurrent, let preview {
                    Section("邀请详情") {
                        LabeledContent("共享清单", value: preview.listTitle)
                        if let owner = preview.ownerDisplayName {
                            LabeledContent("创建者", value: owner)
                        }
                        LabeledContent("当前成员", value: "\(preview.memberCount)/\(preview.maxMembers)")
                        LabeledContent("过期时间", value: preview.expiresAt)

                        Button {
                            Task { await join(token: extractedToken) }
                        } label: {
                            if isJoining {
                                HStack {
                                    ProgressView().controlSize(.small)
                                    Text("加入中…")
                                }
                            } else {
                                Text(preview.alreadyMember ? "进入共享清单" : "确认加入共享清单")
                                    .fontWeight(.semibold)
                            }
                        }
                        .disabled(isJoining || !previewMatchesCurrent)
                    }
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(TodoColors.overdueRed)
                    }
                }
            }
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
