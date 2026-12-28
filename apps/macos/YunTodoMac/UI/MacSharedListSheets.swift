import AppKit
import SwiftUI
import YunleAccountUI

struct MacCreateSharedListSheet: View {
    @Bindable var store: SharedListsStore
    let personalLists: [TodoListItem]
    let personalTasks: [TodoTaskItem]
    let request: CreateSharedListRequest?
    let onCreated: (_ listId: String) -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var title: String
    @State private var selectedSourceListId: String
    @State private var includeCompleted: Bool = false
    @State private var isSubmitting: Bool = false
    @State private var errorMessage: String?
    @State private var pendingCreateId: String = UUID().uuidString.lowercased()
    @State private var retryPlan: RetryPlan?

    private struct RetryPlan {
        let uid: String
        let sessionId: String?
        let listId: String
        var listCreated: Bool
        let title: String
        let tasks: [SharedProjectedTask]
        var nextTaskIndex: Int
    }

    init(
        store: SharedListsStore,
        personalLists: [TodoListItem],
        personalTasks: [TodoTaskItem],
        request: CreateSharedListRequest?,
        onCreated: @escaping (_ listId: String) -> Void
    ) {
        self.store = store
        self.personalLists = personalLists
        self.personalTasks = personalTasks
        self.request = request
        self.onCreated = onCreated

        if let sourceId = request?.sourceListId,
           let source = personalLists.first(where: { $0.id == sourceId })
        {
            _selectedSourceListId = State(initialValue: source.id)
            _title = State(initialValue: SharedCopyProjection.buildSharedCopyTitle(source.value.title))
        } else {
            _selectedSourceListId = State(initialValue: "")
            _title = State(initialValue: "")
        }
    }

    private var inputsLocked: Bool {
        isSubmitting || retryPlan?.listCreated == true
    }

    private var submitButtonTitle: String {
        if isSubmitting {
            return "创建中…"
        }
        if retryPlan?.listCreated == true {
            return "重试未完成复制"
        }
        return selectedSourceListId.isEmpty ? "创建" : "复制并创建"
    }

    var body: some View {
        let sourceTasks: [TodoTaskItem] = selectedSourceListId.isEmpty
            ? []
            : personalTasks.filter { $0.value.listId == selectedSourceListId && (includeCompleted || !$0.value.isCompleted) }
        let projection = SharedCopyProjection.projectPersonalTasks(sourceTasks)

        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                ZStack {
                    Circle()
                        .fill(TodoColors.accent.opacity(0.14))
                        .frame(width: 40, height: 40)
                    Image(systemName: "person.2.badge.plus")
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(TodoColors.accent)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(selectedSourceListId.isEmpty ? "新建共享项目清单" : "复制为共享项目清单")
                        .font(.title3.weight(.semibold))
                    Text("独立协作空间，原个人清单保持不变")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            Form {
                TextField("共享清单名称", text: $title)
                    .disabled(inputsLocked)
                    .onChange(of: title) { _, _ in
                        if !inputsLocked && retryPlan?.listCreated != true {
                            retryPlan = nil
                            pendingCreateId = UUID().uuidString.lowercased()
                        }
                    }

                if !personalLists.isEmpty {
                    Picker("从个人清单复制", selection: $selectedSourceListId) {
                        Text("创建空白共享清单").tag("")
                        ForEach(personalLists) { list in
                            Text(list.value.title).tag(list.id)
                        }
                    }
                    .disabled(inputsLocked)
                    .onChange(of: selectedSourceListId) { _, _ in
                        if !inputsLocked && retryPlan?.listCreated != true {
                            retryPlan = nil
                            pendingCreateId = UUID().uuidString.lowercased()
                        }
                    }

                    if !selectedSourceListId.isEmpty {
                        Toggle("包含已完成待办", isOn: $includeCompleted)
                            .disabled(inputsLocked)
                            .onChange(of: includeCompleted) { _, _ in
                                if !inputsLocked && retryPlan?.listCreated != true {
                                    retryPlan = nil
                                    pendingCreateId = UUID().uuidString.lowercased()
                                }
                            }
                        Text("将复制 \(projection.included.count) 项任务（原个人清单保持不变）")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        ForEach(projection.downgradeSummaryLines, id: \.self) { line in
                            Text("· \(line)")
                                .font(.caption)
                                .foregroundStyle(TodoColors.importantAmber)
                        }
                    }
                }

                if let plan = retryPlan, plan.listCreated, plan.nextTaskIndex < plan.tasks.count {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("共享清单已创建，已复制 \(plan.nextTaskIndex)/\(plan.tasks.count) 项，剩余 \(plan.tasks.count - plan.nextTaskIndex) 项可重试。")
                            .font(.caption)
                            .foregroundStyle(TodoColors.importantAmber)
                        Button("打开已创建的清单") {
                            Task { await openPartiallyCreated(plan: plan) }
                        }
                        .disabled(isSubmitting)
                    }
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.caption)
                        .foregroundStyle(TodoColors.overdueRed)
                }
            }
            .formStyle(.grouped)

            HStack {
                Spacer()
                MacGlassButtonGroup(spacing: 10) {
                    Button("取消") { dismiss() }
                        .macGlassButtonStyle()
                        .controlSize(.large)
                        .keyboardShortcut(.cancelAction)
                        .disabled(isSubmitting)
                    Button(submitButtonTitle) {
                        Task { await submit(tasks: projection.included) }
                    }
                    .macGlassProminentButtonStyle()
                    .controlSize(.large)
                    .keyboardShortcut(.defaultAction)
                    .disabled(
                        isSubmitting
                            || (title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && retryPlan?.listCreated != true)
                    )
                }
            }
        }
        .padding(20)
        .frame(width: 460)
    }

    private func isExpectedSessionValid(uid: String, sessionId: String?) -> Bool {
        store.activeUid == uid && store.activeSessionId == sessionId
    }

    private func openPartiallyCreated(plan: RetryPlan) async {
        guard !isSubmitting else { return }
        guard isExpectedSessionValid(uid: plan.uid, sessionId: plan.sessionId) else {
            errorMessage = "当前登录账号已变更，无法打开原账号刚创建的清单"
            return
        }
        isSubmitting = true
        defer { isSubmitting = false }
        await store.refreshSnapshot(listId: plan.listId, force: true)
        guard isExpectedSessionValid(uid: plan.uid, sessionId: plan.sessionId) else {
            errorMessage = "当前登录账号已变更，已取消跳转"
            return
        }
        onCreated(plan.listId)
        dismiss()
    }

    private func submit(tasks: [SharedProjectedTask]) async {
        guard !isSubmitting else { return }
        if let req = request, !isExpectedSessionValid(uid: req.uid, sessionId: req.sessionId) {
            errorMessage = "当前登录状态已变更，请关闭后重试"
            return
        }
        guard let uid = store.activeUid else {
            errorMessage = "请先登录云乐坊账号后再创建共享清单"
            return
        }
        let sessionId = store.activeSessionId

        var plan: RetryPlan
        if let existing = retryPlan, existing.listCreated {
            guard isExpectedSessionValid(uid: existing.uid, sessionId: existing.sessionId) else {
                errorMessage = "当前登录账号已变更，已中止重试以免跨账号写入"
                return
            }
            plan = existing
        } else {
            let trimmed = title.replacingOccurrences(of: "\u{0000}", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            guard trimmed.unicodeScalars.count <= SharedCopyProjection.maxListTitleCodePoints else {
                errorMessage = "共享清单名称不能超过 \(SharedCopyProjection.maxListTitleCodePoints) 个字符"
                return
            }
            plan = RetryPlan(
                uid: uid,
                sessionId: sessionId,
                listId: pendingCreateId,
                listCreated: false,
                title: trimmed,
                tasks: tasks,
                nextTaskIndex: 0
            )
            retryPlan = plan
        }

        isSubmitting = true
        defer { isSubmitting = false }
        errorMessage = nil

        do {
            if !plan.listCreated {
                guard isExpectedSessionValid(uid: plan.uid, sessionId: plan.sessionId) else {
                    errorMessage = "当前登录账号已变更，已中止创建"
                    return
                }
                _ = try await store.createSharedListIdempotent(
                    id: plan.listId,
                    title: plan.title,
                    expectedUid: plan.uid,
                    expectedSessionId: plan.sessionId
                )
                plan.listCreated = true
                retryPlan = plan
            }

            while plan.nextTaskIndex < plan.tasks.count {
                guard isExpectedSessionValid(uid: plan.uid, sessionId: plan.sessionId) else {
                    errorMessage = "当前登录账号已变更，已中止复制以免写入其他账号"
                    return
                }
                let item = plan.tasks[plan.nextTaskIndex]
                _ = try await store.mutateTask(
                    listId: plan.listId,
                    taskId: item.taskId,
                    expectedVersion: 0,
                    value: item.value,
                    mutationId: item.mutationId,
                    expectedUid: plan.uid,
                    expectedSessionId: plan.sessionId
                )
                plan.nextTaskIndex += 1
                retryPlan = plan
            }

            await store.refreshSnapshot(listId: plan.listId, force: true)
            guard isExpectedSessionValid(uid: plan.uid, sessionId: plan.sessionId) else {
                errorMessage = "当前登录账号已变更，已取消跳转"
                return
            }
            onCreated(plan.listId)
            dismiss()
        } catch {
            if plan.listCreated && plan.nextTaskIndex < plan.tasks.count {
                errorMessage = "共享清单已创建，已复制 \(plan.nextTaskIndex)/\(plan.tasks.count) 项，失败原因：\(error.localizedDescription)"
            } else {
                errorMessage = error.localizedDescription
            }
        }
    }
}

struct MacJoinSharedListSheet: View {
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
    @State private var skipNextDebounce: Bool = false
    @State private var preservedErrorInput: String?
    @State private var isLoadingPreview: Bool = false
    @State private var isJoining: Bool = false
    @State private var errorMessage: String?
    @FocusState private var isInputFocused: Bool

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
        let previewMatchesCurrent = preview != nil
            && extractedToken != nil
            && previewForToken == extractedToken
            && previewForUid == store.activeUid
            && previewForSessionId == store.activeSessionId

        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                Text("加入共享清单")
                    .font(.title3.weight(.semibold))
                Text("粘贴邀请链接或口令，将自动核验清单详情。")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }

            HStack(spacing: 8) {
                Image(systemName: "link")
                    .font(.system(size: 13))
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)

                TextField("", text: $rawInput, prompt: Text("https://.../join#token=... 或口令"))
                    .textFieldStyle(.plain)
                    .focused($isInputFocused)
                    .disabled(isJoining)
                    .accessibilityLabel("邀请链接或口令")
                    .accessibilityIdentifier("mac_join_shared_input")
                    .onSubmit {
                        handleSubmit(token: extractedToken, previewMatchesCurrent: previewMatchesCurrent)
                    }

                if isLoadingPreview {
                    ProgressView()
                        .controlSize(.small)
                        .accessibilityLabel("正在核验邀请详情")
                } else if !rawInput.isEmpty {
                    Button {
                        rawInput = ""
                        preservedErrorInput = nil
                        invalidatePreview()
                        errorMessage = nil
                        isInputFocused = true
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .disabled(isJoining)
                    .accessibilityLabel("清除输入")
                } else {
                    Button("粘贴") {
                        pasteFromClipboard()
                    }
                    .buttonStyle(.borderless)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(TodoColors.accent)
                    .disabled(isJoining)
                    .accessibilityIdentifier("mac_join_shared_paste_button")
                }
            }
            .padding(.horizontal, 12)
            .frame(height: 36)
            .macSheetInputSurface(isFocused: isInputFocused)

            if previewMatchesCurrent, let preview {
                let ownerPrefix: String = {
                    if let owner = preview.ownerDisplayName?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !owner.isEmpty
                    {
                        return "\(owner) 邀请 · "
                    }
                    return ""
                }()

                HStack(spacing: 10) {
                    MacSharedMemberAvatar(
                        displayName: preview.ownerDisplayName ?? "协作者",
                        uid: preview.listId,
                        avatarUrl: preview.ownerAvatarUrl,
                        size: 34
                    )
                    VStack(alignment: .leading, spacing: 2) {
                        Text(preview.listTitle)
                            .font(.subheadline.weight(.semibold))
                            .lineLimit(1)
                        Text("\(ownerPrefix)成员 \(preview.memberCount)/\(preview.maxMembers) · \(SharedPresentationFormatter.formatExpiryDetail(preview.expiresAt))")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                }
                .padding(10)
                .macSheetCardSurface(minimumCornerRadius: 14)
                .transition(.opacity.combined(with: .move(edge: .top)))
            }

            if let errorMessage {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(TodoColors.overdueRed)
                        .accessibilityHidden(true)
                    Text(errorMessage)
                        .font(.caption)
                        .foregroundStyle(TodoColors.overdueRed)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    if let token = extractedToken, !isLoadingPreview {
                        Button("重试") {
                            Task { await loadPreview(token: token) }
                        }
                        .buttonStyle(.borderless)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(TodoColors.accent)
                    }
                }
                .transition(.opacity)
            }

            HStack {
                Spacer()
                MacGlassButtonGroup(spacing: 10) {
                    Button("取消") { dismiss() }
                        .macGlassButtonStyle()
                        .controlSize(.large)
                        .keyboardShortcut(.cancelAction)
                        .disabled(isJoining)
                        .accessibilityIdentifier("mac_join_shared_cancel_button")
                    Button(isJoining ? "加入中…" : (preview?.alreadyMember == true ? "进入清单" : "确认加入")) {
                        Task { await join(token: extractedToken) }
                    }
                    .macGlassProminentButtonStyle()
                    .controlSize(.large)
                    .keyboardShortcut(.defaultAction)
                    .disabled(!previewMatchesCurrent || extractedToken == nil || isJoining || isLoadingPreview)
                    .accessibilityIdentifier("mac_join_shared_confirm_button")
                }
            }
        }
        .padding(22)
        .frame(width: 390)
        .fixedSize(horizontal: false, vertical: true)
        .animation(.easeInOut(duration: 0.16), value: preview?.listId)
        .animation(.easeInOut(duration: 0.16), value: errorMessage)
        .onAppear {
            if rawInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                isInputFocused = true
            }
        }
        .onChange(of: rawInput) { _, nextValue in
            if SharedInviteTokenParser.extractToken(from: nextValue) != previewForToken {
                invalidatePreview()
            }
            if preservedErrorInput == nextValue {
                preservedErrorInput = nil
            } else {
                preservedErrorInput = nil
                errorMessage = nil
            }
        }
        .onChange(of: store.activeUid) { _, _ in
            invalidatePreview()
        }
        .onChange(of: store.activeSessionId) { _, _ in
            invalidatePreview()
        }
        .task(id: extractedToken) {
            guard let token = extractedToken else { return }
            if previewMatchesCurrent { return }
            let shouldSkipDelay = skipNextDebounce
                || (token == SharedInviteTokenParser.extractToken(from: initialInput))
            skipNextDebounce = false
            if !shouldSkipDelay {
                try? await Task.sleep(for: .milliseconds(220))
                guard !Task.isCancelled,
                      SharedInviteTokenParser.extractToken(from: rawInput) == token
                else { return }
            }
            await loadPreview(token: token)
        }
    }

    private func pasteFromClipboard() {
        guard let pasted = NSPasteboard.general.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !pasted.isEmpty
        else {
            errorMessage = "剪贴板为空"
            return
        }
        skipNextDebounce = true
        if SharedInviteTokenParser.extractToken(from: pasted) != nil {
            preservedErrorInput = nil
            errorMessage = nil
            rawInput = pasted
        } else {
            preservedErrorInput = pasted
            rawInput = pasted
            errorMessage = "剪贴板中未识别到有效的邀请链接或口令"
        }
    }

    private func handleSubmit(token: String?, previewMatchesCurrent: Bool) {
        guard !isJoining && !isLoadingPreview else { return }
        if previewMatchesCurrent, let token {
            Task { await join(token: token) }
        } else if let token {
            Task { await loadPreview(token: token) }
        } else if !rawInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            errorMessage = "未识别到有效的邀请链接或口令"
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
        guard let token else { return }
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
            guard !Task.isCancelled,
                  previewRequestSeq == reqSeq,
                  SharedInviteTokenParser.extractToken(from: rawInput) == token,
                  store.activeUid == startUid,
                  store.activeSessionId == startSessionId
            else { return }
            preview = fetched
            previewForToken = token
            previewForUid = startUid
            previewForSessionId = startSessionId
        } catch {
            guard !Task.isCancelled,
                  previewRequestSeq == reqSeq,
                  SharedInviteTokenParser.extractToken(from: rawInput) == token,
                  store.activeUid == startUid,
                  store.activeSessionId == startSessionId
            else { return }
            errorMessage = error.localizedDescription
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
        defer { isJoining = false }
        errorMessage = nil
        do {
            let joined = try await store.joinInvite(
                token: token,
                expectedUid: uid,
                expectedSessionId: sessionId
            )
            onJoined(joined.list.id)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

struct MacShareManageSheet: View {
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
    @State private var latestInviteUrl: String?
    @State private var lastCreatedRuleLabel: String = "7 天有效 · 限 20 人"
    @State private var copiedInvite: Bool = false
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
        let current = store.snapshotsByListId[listId] ?? snapshot
        let isOwner = current.list.role == .owner
        let activeMembers = current.members.filter(\.active)
        let invites = store.invitesByListId[listId] ?? []

        VStack(alignment: .leading, spacing: 14) {
            heroHeader(
                snapshot: current,
                isOwner: isOwner,
                activeMembers: activeMembers
            )

            Form {
                if isOwner || current.list.isAdmin == true {
                    Section("邀请协作者") {
                        Button {
                            Task { await createInvite() }
                        } label: {
                            HStack(spacing: 6) {
                                if isCreatingInvite {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Image(systemName: "link.badge.plus")
                                }
                                Text(isCreatingInvite ? "正在生成邀请链接…" : "生成邀请链接")
                                    .fontWeight(.semibold)
                            }
                            .frame(maxWidth: .infinity)
                        }
                        .macGlassProminentButtonStyle()
                        .tint(TodoColors.accent)
                        .controlSize(.large)
                        .disabled(isBusy || isCreatingInvite)

                        DisclosureGroup("链接规则：\(currentRuleLabel)", isExpanded: $showInviteOptions) {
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
                        }

                        if let latestInviteUrl, let shareUrl = URL(string: latestInviteUrl) {
                            VStack(alignment: .leading, spacing: 10) {
                                HStack(spacing: 6) {
                                    Image(systemName: "checkmark.seal.fill")
                                        .foregroundStyle(TodoColors.todayGreen)
                                    Text("邀请链接已就绪")
                                        .font(.caption.weight(.semibold))
                                    Spacer()
                                    Text(lastCreatedRuleLabel)
                                        .font(.caption2.weight(.medium))
                                        .foregroundStyle(TodoColors.accent)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 2)
                                        .background(TodoColors.accent.opacity(0.12), in: Capsule())
                                }

                                Text(SharedPresentationFormatter.compactInviteURL(latestInviteUrl))
                                    .font(.caption.monospaced())
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                    .textSelection(.enabled)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))

                                MacGlassButtonGroup(spacing: 8) {
                                    Button {
                                        copyInvite(latestInviteUrl)
                                    } label: {
                                        HStack(spacing: 5) {
                                            Image(systemName: copiedInvite ? "checkmark" : "doc.on.doc")
                                            Text(copiedInvite ? "已复制" : "复制链接")
                                        }
                                    }
                                    .macGlassButtonStyle()
                                    .tint(copiedInvite ? TodoColors.todayGreen : TodoColors.accent)
                                    .controlSize(.small)

                                    ShareLink(
                                        item: shareUrl,
                                        subject: Text("加入共享清单「\(current.list.title)」"),
                                        message: Text("邀请你一起协作「\(current.list.title)」：")
                                    ) {
                                        HStack(spacing: 5) {
                                            Image(systemName: "square.and.arrow.up")
                                            Text("分享")
                                        }
                                    }
                                    .macGlassProminentButtonStyle()
                                    .tint(TodoColors.accent)
                                    .controlSize(.small)
                                }
                            }
                            .padding(10)
                            .background(TodoColors.accent.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
                            .overlay(
                                RoundedRectangle(cornerRadius: 10)
                                    .stroke(TodoColors.accent.opacity(0.2), lineWidth: 1)
                            )
                        }
                    }

                    if store.loadingInviteIds.contains(listId) || !invites.isEmpty {
                        Section("有效邀请链接（\(invites.count)）") {
                            if store.loadingInviteIds.contains(listId) && invites.isEmpty {
                                HStack(spacing: 8) {
                                    ProgressView().controlSize(.small)
                                    Text("正在同步有效邀请…")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                            } else {
                                ForEach(invites) { invite in
                                    HStack(spacing: 10) {
                                        VStack(alignment: .leading, spacing: 4) {
                                            Text("已用 \(invite.useCount)/\(invite.maxUses) 次")
                                                .font(.subheadline.weight(.medium))
                                            ProgressView(
                                                value: Double(min(invite.useCount, max(1, invite.maxUses))),
                                                total: Double(max(1, invite.maxUses))
                                            )
                                            .tint(TodoColors.accent)
                                            Text(SharedPresentationFormatter.formatExpiryDetail(invite.expiresAt))
                                                .font(.caption)
                                                .foregroundStyle(.secondary)
                                        }
                                        Spacer()
                                        Button("撤销", role: .destructive) {
                                            Task { await revokeInvite(invite.id) }
                                        }
                                        .controlSize(.small)
                                        .disabled(isBusy)
                                    }
                                    .padding(.vertical, 2)
                                }
                            }
                        }
                    }
                }

                Section {
                    if isOwner {
                        Toggle("允许协作者删除任意待办", isOn: Binding(
                            get: { current.list.allowCollaboratorDelete },
                            set: { nextValue in
                                Task { await updateCollaboratorDelete(nextValue) }
                            }
                        ))
                        .disabled(isBusy)
                    } else {
                        LabeledContent(
                            "协作者删除权限",
                            value: current.list.allowCollaboratorDelete ? "可删任意待办" : "仅可删自己创建"
                        )
                    }
                } header: {
                    Text("协作权限")
                } footer: {
                    Text(
                        current.list.allowCollaboratorDelete
                            ? "已开启：所有协作者都可删除清单内的任意待办（含他人创建与已完成项）。"
                            : "默认关闭：协作者仅可删除自己创建的待办，清单拥有者可随时调整。"
                    )
                }

                Section("成员（\(activeMembers.count)）") {
                    ForEach(activeMembers) { member in
                        let displayName = memberDisplayName(member)
                        HStack(spacing: 10) {
                            MacSharedMemberAvatar(
                                displayName: displayName,
                                uid: member.uid,
                                avatarUrl: member.avatarUrl,
                                size: 30
                            )
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(displayName)
                                        .font(.subheadline.weight(.medium))
                                    if member.uid == store.activeUid {
                                        Text("我")
                                            .font(.caption2.weight(.semibold))
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 1)
                                            .background(TodoColors.accent.opacity(0.12), in: Capsule())
                                            .foregroundStyle(TodoColors.accent)
                                    }
                                }
                                Text(
                                    member.role == .owner
                                        ? "拥有者 · 可管理成员与删除任意待办"
                                        : member.isAdmin == true ? "管理员 · 可管理普通成员与删除任意待办"
                                        : (current.list.allowCollaboratorDelete
                                            ? "协作者 · 可增改完成与删除任意待办"
                                            : "协作者 · 可增改完成与删除自己创建")
                                )
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            if isOwner && member.role != .owner {
                                Button(member.isAdmin == true ? "撤销管理员" : "设为管理员") {
                                    Task {
                                        isBusy = true
                                        defer { isBusy = false }
                                        do {
                                            try await store.setAdmin(
                                                listId: listId, targetUid: member.uid,
                                                isAdmin: member.isAdmin != true, listRevision: current.list.listRevision
                                            )
                                        } catch {
                                            errorMessage = error.localizedDescription
                                        }
                                    }
                                }
                                .buttonStyle(.borderless)
                                .disabled(isBusy)
                                .accessibilityIdentifier("shared.admin.\(member.uid)")
                            }
                            if (isOwner || (current.list.isAdmin == true && member.isAdmin != true)) && member.role != .owner && member.uid != store.activeUid {
                                Button("移除", role: .destructive) {
                                    memberPendingRemoval = member
                                }
                                .controlSize(.small)
                                .disabled(isBusy)
                            }
                        }
                    }
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(TodoColors.overdueRed)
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
            .formStyle(.grouped)

            HStack {
                Spacer()
                Button("完成") { dismiss() }
                    .macGlassProminentButtonStyle()
                    .controlSize(.large)
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 520, height: 580)
        .task(id: listId) {
            if isOwner || current.list.isAdmin == true {
                await store.loadInvites(listId: listId)
            }
        }
        .onDisappear {
            copyResetTask?.cancel()
            copyResetTask = nil
        }
        .confirmationDialog("解散此共享清单？", isPresented: $isConfirmingDissolve, titleVisibility: .visible) {
            Button("解散共享清单", role: .destructive) {
                Task { await dissolveList() }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("解散后所有成员将无法访问「\(current.list.title)」，其中的共享待办将被永久删除。")
        }
        .confirmationDialog("退出此共享清单？", isPresented: $isConfirmingLeave, titleVisibility: .visible) {
            Button("退出共享清单", role: .destructive) {
                Task { await leaveList() }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("退出后你将无法继续查看或编辑「\(current.list.title)」。")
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
    }

    @ViewBuilder
    private func heroHeader(
        snapshot: SharedListSnapshot,
        isOwner: Bool,
        activeMembers: [SharedListMember]
    ) -> some View {
        let visibleMembers = Array(activeMembers.prefix(4))
        let extraCount = max(0, activeMembers.count - visibleMembers.count)

        HStack(spacing: 14) {
            HStack(spacing: -10) {
                ForEach(visibleMembers) { member in
                    MacSharedMemberAvatar(
                        displayName: memberDisplayName(member),
                        uid: member.uid,
                        avatarUrl: member.avatarUrl,
                        size: 38
                    )
                    .overlay(
                        Circle()
                            .stroke(Color(nsColor: .windowBackgroundColor), lineWidth: 2)
                    )
                }
                if extraCount > 0 {
                    ZStack {
                        Circle()
                            .fill(Color.primary.opacity(0.08))
                            .frame(width: 38, height: 38)
                        Text("+\(extraCount)")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
                    .overlay(
                        Circle()
                            .stroke(Color(nsColor: .windowBackgroundColor), lineWidth: 2)
                    )
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                if isOwner && isEditingTitle {
                    HStack(spacing: 8) {
                        TextField("输入清单名称", text: $renameText)
                            .textFieldStyle(.roundedBorder)
                            .focused($isRenameFieldFocused)
                            .onSubmit {
                                Task { await renameList() }
                            }
                        MacGlassButtonGroup(spacing: 6) {
                            Button("保存") {
                                Task { await renameList() }
                            }
                            .macGlassProminentButtonStyle()
                            .controlSize(.small)
                            .disabled(isBusy || renameText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            Button("取消") {
                                renameText = snapshot.list.title
                                isEditingTitle = false
                                isRenameFieldFocused = false
                            }
                            .macGlassButtonStyle()
                            .controlSize(.small)
                        }
                    }
                } else {
                    HStack(spacing: 6) {
                        Text(snapshot.list.title)
                            .font(.title3.weight(.semibold))
                            .lineLimit(1)
                        if isOwner {
                            Button {
                                renameText = snapshot.list.title
                                isEditingTitle = true
                                isRenameFieldFocused = true
                            } label: {
                                Image(systemName: "pencil.circle.fill")
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                            .help("重命名共享清单")
                        }
                    }
                }

                HStack(spacing: 8) {
                    Text(isOwner ? "拥有者" : (snapshot.list.isAdmin == true ? "管理员" : "协作者"))
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(
                            (isOwner ? TodoColors.accent : TodoColors.inboxTeal).opacity(0.14),
                            in: Capsule()
                        )
                        .foregroundStyle(isOwner ? TodoColors.accent : TodoColors.inboxTeal)

                    Text("\(activeMembers.count) 位成员")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            Spacer()
        }
        .padding(.horizontal, 4)
    }

    private func memberDisplayName(_ member: SharedListMember) -> String {
        let name = member.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (name?.isEmpty == false ? name : nil) ?? String(member.uid.prefix(8))
    }

    private func copyInvite(_ urlString: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(urlString, forType: .string)
        copiedInvite = true
        copyResetTask?.cancel()
        copyResetTask = Task {
            try? await Task.sleep(for: .seconds(2.5))
            guard !Task.isCancelled else { return }
            copiedInvite = false
        }
    }

    private func updateCollaboratorDelete(_ allow: Bool) async {
        isBusy = true
        defer { isBusy = false }
        errorMessage = nil
        do {
            _ = try await store.updateSharedList(listId: listId, allowCollaboratorDelete: allow)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func renameList() async {
        let trimmed = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isBusy = true
        defer { isBusy = false }
        errorMessage = nil
        do {
            _ = try await store.renameSharedList(listId: listId, title: trimmed)
            isEditingTitle = false
            isRenameFieldFocused = false
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func createInvite() async {
        isCreatingInvite = true
        defer { isCreatingInvite = false }
        errorMessage = nil
        do {
            let capturedRule = currentRuleLabel
            let created = try await store.createInvite(listId: listId, expiresInHours: expiresInHours, maxUses: maxUses)
            latestInviteUrl = SharedInviteTokenParser.buildInviteShareURL(token: created.token)
            lastCreatedRuleLabel = capturedRule
            copiedInvite = false
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func revokeInvite(_ inviteId: String) async {
        isBusy = true
        defer { isBusy = false }
        errorMessage = nil
        do {
            try await store.revokeInvite(listId: listId, inviteId: inviteId)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func removeMember(_ uid: String) async {
        isBusy = true
        defer { isBusy = false }
        errorMessage = nil
        do {
            try await store.removeMember(listId: listId, targetUid: uid)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func dissolveList() async {
        isBusy = true
        defer { isBusy = false }
        errorMessage = nil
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
        errorMessage = nil
        do {
            try await store.removeMember(listId: listId, targetUid: "me")
            onDissolvedOrLeft()
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

struct MacSharedMemberAvatar: View {
    let displayName: String?
    let uid: String
    var avatarUrl: String? = nil
    let size: CGFloat

    private static var allowsLoopbackAvatar: Bool {
        guard let host = URL(string: TodoConfig.authOrigin)?.host?.lowercased() else { return false }
        return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]" || host.hasSuffix(".localhost")
    }

    var body: some View {
        let color = TodoColors.memberAvatarColor(for: uid, displayName: displayName)
        let initial = SharedPresentationFormatter.avatarInitial(displayName: displayName, uid: uid)
        let validURL = YunleAccountAvatar.validatedAvatarURL(avatarUrl, allowLoopbackHTTP: Self.allowsLoopbackAvatar)

        YunleAccountAvatar(
            url: validURL,
            size: size,
            isAuthenticated: true,
            fallbackSymbol: "person.fill",
            fallbackText: initial,
            fallbackColor: color
        )
        .overlay(
            Circle()
                .strokeBorder(validURL != nil ? Color.primary.opacity(0.08) : color.opacity(0.28), lineWidth: 1)
        )
    }
}

struct MacSharedGroupTagsSheet: View {
    let listId: String
    @Bindable var store: SharedListsStore
    @Environment(\.dismiss) private var dismiss

    @State private var draftGroupTags: [String] = []
    @State private var newGroupTagText: String = ""
    @State private var renameFromTag: String = ""
    @State private var renameToTag: String = ""
    @State private var isSavingGroupTags: Bool = false
    @State private var isRenamingTag: Bool = false
    @State private var errorMessage: String?
    @State private var statusMessage: String?

    var body: some View {
        let snapshot = store.snapshotsByListId[listId]
        let listTags = TodoTagHelper.tagCountsFromLists(
            (snapshot?.tasks ?? []).filter { $0.deletedAt == nil }.compactMap { $0.value?.tags }
        ).map(\.label)
        let knownTags = TodoTagHelper.normalizeGroupTags((snapshot?.list.groupTags ?? []) + listTags)
        let pinnedKeys = Set(draftGroupTags.map { TodoTagHelper.tagKey($0) })
        let unpinnedSuggestions = listTags.filter { !pinnedKeys.contains(TodoTagHelper.tagKey($0)) }
        let normalizedTarget = TodoTagHelper.normalizeSingle(renameToTag, maxCodePoints: TodoTagHelper.maxLength)
        let willMerge: Bool = {
            guard !renameFromTag.isEmpty, !normalizedTarget.isEmpty else { return false }
            let toKey = TodoTagHelper.tagKey(normalizedTarget)
            let fromKey = TodoTagHelper.tagKey(renameFromTag)
            return toKey != fromKey && knownTags.contains { TodoTagHelper.tagKey($0) == toKey }
        }()

        VStack(alignment: .leading, spacing: 14) {
            Text("管理共享分组标签")
                .font(.title3.weight(.semibold))
            Text("所有成员均可管理置顶分组顺序或原子重命名/合并标签；「平铺 / 按标签分组」视图偏好仅保存在本机。")
                .font(.caption)
                .foregroundStyle(.secondary)

            if let errorMessage {
                Text(errorMessage)
                    .font(.caption)
                    .foregroundStyle(TodoColors.overdueRed)
            } else if let statusMessage {
                Text(statusMessage)
                    .font(.caption)
                    .foregroundStyle(TodoColors.accent)
            }

            Form {
                Section("置顶分组标签（\(draftGroupTags.count)/\(TodoTagHelper.maxGroupTags)）") {
                    HStack(spacing: 8) {
                        TextField("输入标签名，如：前端、macOS…", text: $newGroupTagText)
                            .onSubmit {
                                addGroupTag(newGroupTagText)
                            }
                        Button("添加分组") {
                            addGroupTag(newGroupTagText)
                        }
                        .disabled(TodoTagHelper.normalizeSingle(newGroupTagText, maxCodePoints: TodoTagHelper.maxLength).isEmpty)
                    }

                    if !unpinnedSuggestions.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(unpinnedSuggestions, id: \.self) { tag in
                                    Button("+ \(tag)") {
                                        addGroupTag(tag)
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                }
                            }
                        }
                    }

                    if draftGroupTags.isEmpty {
                        Text("暂无置顶分组；切换到「按标签分组」时将按待办首个标签自动归组。")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(Array(draftGroupTags.enumerated()), id: \.element) { idx, tag in
                            HStack(spacing: 8) {
                                Circle()
                                    .fill(TodoColors.tagAccentColor(for: tag))
                                    .frame(width: 8, height: 8)
                                Text(tag)
                                Spacer()
                                Button {
                                    moveGroupTag(from: idx, delta: -1)
                                } label: {
                                    Image(systemName: "arrow.up")
                                }
                                .buttonStyle(.borderless)
                                .disabled(idx == 0)

                                Button {
                                    moveGroupTag(from: idx, delta: 1)
                                } label: {
                                    Image(systemName: "arrow.down")
                                }
                                .buttonStyle(.borderless)
                                .disabled(idx == draftGroupTags.count - 1)

                                Button(role: .destructive) {
                                    draftGroupTags.remove(at: idx)
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                }
                                .buttonStyle(.borderless)
                            }
                        }
                    }

                    HStack {
                        Spacer()
                        Button(isSavingGroupTags ? "保存中…" : "保存分组顺序") {
                            Task { await saveGroupTags() }
                        }
                        .macGlassProminentButtonStyle()
                        .disabled(isSavingGroupTags || isRenamingTag)
                    }
                }

                if !knownTags.isEmpty {
                    Section("重命名 / 合并标签（全清单原子生效）") {
                        Picker("原标签", selection: $renameFromTag) {
                            ForEach(knownTags, id: \.self) { tag in
                                Text(tag).tag(tag)
                            }
                        }
                        TextField("新标签名（输入已有名称可合并）", text: $renameToTag)
                        if willMerge {
                            Text("将合并到已有标签「\(normalizedTarget)」并自动去重。")
                                .font(.caption)
                                .foregroundStyle(TodoColors.accent)
                        }
                        HStack {
                            Spacer()
                            Button(isRenamingTag ? "应用中…" : "应用重命名 / 合并") {
                                Task { await renameTag(target: normalizedTarget) }
                            }
                            .disabled(
                                isRenamingTag
                                    || isSavingGroupTags
                                    || renameFromTag.isEmpty
                                    || normalizedTarget.isEmpty
                                    || renameFromTag == normalizedTarget
                            )
                        }
                    }
                }
            }
            .formStyle(.grouped)

            HStack {
                Spacer()
                Button("关闭") { dismiss() }
                    .macGlassButtonStyle()
                    .controlSize(.large)
                    .keyboardShortcut(.cancelAction)
            }
        }
        .padding(20)
        .frame(width: 500, height: 540)
        .onAppear {
            syncDraftsFromStore()
        }
    }

    private func syncDraftsFromStore() {
        let current = store.snapshotsByListId[listId]
        draftGroupTags = TodoTagHelper.normalizeGroupTags(current?.list.groupTags ?? [])
        let listTags = TodoTagHelper.tagCountsFromLists(
            (current?.tasks ?? []).filter { $0.deletedAt == nil }.compactMap { $0.value?.tags }
        ).map(\.label)
        let known = TodoTagHelper.normalizeGroupTags(draftGroupTags + listTags)
        if renameFromTag.isEmpty || !known.contains(renameFromTag) {
            renameFromTag = known.first ?? ""
        }
    }

    private func addGroupTag(_ raw: String) {
        let clean = TodoTagHelper.normalizeSingle(raw, maxCodePoints: TodoTagHelper.maxLength)
        guard !clean.isEmpty else { return }
        if draftGroupTags.contains(where: { TodoTagHelper.tagKey($0) == TodoTagHelper.tagKey(clean) }) {
            if raw == newGroupTagText { newGroupTagText = "" }
            return
        }
        guard draftGroupTags.count < TodoTagHelper.maxGroupTags else {
            errorMessage = "最多支持置顶 \(TodoTagHelper.maxGroupTags) 个分组标签"
            return
        }
        draftGroupTags.append(clean)
        if raw == newGroupTagText { newGroupTagText = "" }
        errorMessage = nil
    }

    private func moveGroupTag(from index: Int, delta: Int) {
        let nextIndex = index + delta
        guard nextIndex >= 0, nextIndex < draftGroupTags.count else { return }
        let item = draftGroupTags.remove(at: index)
        draftGroupTags.insert(item, at: nextIndex)
    }

    private func saveGroupTags() async {
        isSavingGroupTags = true
        defer { isSavingGroupTags = false }
        errorMessage = nil
        statusMessage = nil
        do {
            let updated = try await store.updateSharedListGroupTags(listId: listId, groupTags: draftGroupTags)
            draftGroupTags = TodoTagHelper.normalizeGroupTags(updated.groupTags)
            statusMessage = "已保存分组标签"
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func renameTag(target: String) async {
        guard !renameFromTag.isEmpty, !target.isEmpty, renameFromTag != target else { return }
        isRenamingTag = true
        defer { isRenamingTag = false }
        errorMessage = nil
        statusMessage = nil
        do {
            let res = try await store.renameSharedListTag(listId: listId, fromTag: renameFromTag, toTag: target)
            syncDraftsFromStore()
            renameFromTag = res.toTag
            renameToTag = ""
            statusMessage = "已将「\(res.fromTag)」更新为「\(res.toTag)」（影响 \(res.updatedTaskCount) 项）"
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

struct MacSharedHelpSheet: View {
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                ZStack {
                    Circle()
                        .fill(TodoColors.accent.opacity(0.14))
                        .frame(width: 42, height: 42)
                    Image(systemName: "person.2.fill")
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(TodoColors.accent)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text("共享项目清单使用指南")
                        .font(.title3.weight(.semibold))
                    Text("不用学 GitHub Issue，发一个链接就能一起记录和推进待办")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            VStack(alignment: .leading, spacing: 10) {
                Text("三步开始协作")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                macStepRow(
                    number: "1",
                    title: "创建或复制项目清单",
                    detail: "新建空白共享清单，或从个人清单带降级预览复制基础待办。"
                )
                macStepRow(
                    number: "2",
                    title: "生成并分享邀请链接",
                    detail: "进入清单右上角「分享与成员」，生成 /join#token=... 链接发给协作者。"
                )
                macStepRow(
                    number: "3",
                    title: "加入后实时协同推进",
                    detail: "协作者核验加入即可增改待办、指派成员并采用乐观锁避免覆盖。"
                )
            }
            .padding(12)
            .macSheetCardSurface(minimumCornerRadius: 12)

            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    Label("分工权限清晰", systemImage: "person.2.badge.key")
                        .font(.caption.weight(.semibold))
                    Text("所有成员都能新增、修改、完成和指派待办。普通成员默认只能删除自己创建的待办。拥有者和管理员可以删除任意待办、管理邀请和移除普通成员。仅拥有者可以授权或撤销管理员、调整清单设置和解散清单。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .macSheetCardSurface(minimumCornerRadius: 12)

                VStack(alignment: .leading, spacing: 4) {
                    Label("隐私数据隔离", systemImage: "lock.shield")
                        .font(.caption.weight(.semibold))
                    Text("仅同步标题、状态、重要度、纯文本备注、截止日、子步骤与链接，不混入个人提醒与备份。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .macSheetCardSurface(minimumCornerRadius: 12)
            }

            HStack {
                Spacer()
                Button("知道了") { dismiss() }
                    .macGlassProminentButtonStyle()
                    .controlSize(.large)
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 500)
    }

    private func macStepRow(number: String, title: String, detail: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text(number)
                .font(.caption.weight(.bold))
                .foregroundStyle(.white)
                .frame(width: 20, height: 20)
                .background(TodoColors.accent, in: Circle())
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.medium))
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }
}
