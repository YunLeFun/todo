import SwiftUI
import UIKit
import UniformTypeIdentifiers
#if canImport(WidgetKit)
import WidgetKit
#endif

final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        Task { @MainActor [weak self] in
            guard let self else { return }
            let extracted = await self.extractSharedPayload()
            let capturedUid = TodoConfig.readSharedActiveUidStrict()
            let loadResult: (lists: [TodoListItem], errorMessage: String?) = if let capturedUid {
                self.loadAvailableLists(uid: capturedUid)
            } else {
                ([], "账号状态暂未就绪，请先打开云待办确认登录状态")
            }

            let captureView = ShareCaptureView(
                initialTitle: extracted.title,
                sharedURL: extracted.url,
                lists: loadResult.lists,
                initialError: loadResult.errorMessage,
                onCancel: { [weak self] in
                    self?.extensionContext?.completeRequest(returningItems: nil)
                },
                onSave: { [weak self] title, listId, important, addToToday in
                    guard let self else { return "本地数据库暂时不可用" }
                    guard let capturedUid else {
                        return "账号状态暂未就绪，请先打开云待办确认登录状态"
                    }
                    return self.saveSharedTask(
                        title: title,
                        sharedURL: extracted.url,
                        listId: listId,
                        important: important,
                        addToToday: addToToday,
                        expectedUid: capturedUid
                    )
                }
            )

            let hosting = UIHostingController(rootView: captureView)
            addChild(hosting)
            hosting.view.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(hosting.view)
            NSLayoutConstraint.activate([
                hosting.view.topAnchor.constraint(equalTo: view.topAnchor),
                hosting.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
                hosting.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
                hosting.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            ])
            hosting.didMove(toParent: self)
        }
    }

    private func loadAvailableLists(uid: String) -> (lists: [TodoListItem], errorMessage: String?) {
        do {
            let store = try SqliteTodoLocalStore.openShared()
            let records = try store.tryListRecords(uid: uid)
            let lists: [TodoListItem] = records
                .filter { $0.kind == .list && $0.deletedAt == nil && $0.valueJson != nil }
                .compactMap { rec in
                    guard let raw = rec.valueJson, let val = TodoJson.parseListValue(raw) else { return nil }
                    return TodoListItem(id: rec.id, version: rec.version, value: val, updatedAt: rec.updatedAt)
                }
                .sorted { $0.value.title.localizedCaseInsensitiveCompare($1.value.title) == .orderedAscending }
            return (lists, nil)
        } catch {
            let msg = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return ([], msg)
        }
    }

    private func saveSharedTask(
        title: String,
        sharedURL: URL?,
        listId: String?,
        important: Bool,
        addToToday: Bool,
        expectedUid: String
    ) -> String? {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "待办标题不能为空" }
        guard trimmed.unicodeScalars.count <= TodoRepository.maxTitleLength else {
            return "待办标题不能超过 \(TodoRepository.maxTitleLength) 个字符"
        }

        guard let currentUid = TodoConfig.readSharedActiveUidStrict(),
              currentUid == expectedUid
        else {
            return "账号已切换或状态未就绪，请关闭并重新打开分享页面"
        }

        let localOnly = (currentUid == TodoConfig.localUid)
        let today = Date()
        let todayKey = addToToday ? TodoDateUtils.todayKey(today: today) : nil

        var linked: [TodoLinkedResource] = []
        if let sharedURL, sharedURL.scheme?.lowercased() == "https" {
            linked.append(
                TodoLinkedResource(
                    id: UUID().uuidString.lowercased(),
                    webUrl: sharedURL.absoluteString,
                    applicationName: "iOS Share",
                    displayName: sharedURL.host ?? sharedURL.absoluteString
                )
            )
        }

        let noteText: String? = if let sharedURL, sharedURL.scheme?.lowercased() != "https" {
            sharedURL.absoluteString
        } else {
            nil
        }

        do {
            let store = try SqliteTodoLocalStore.openShared()
            let now = Date()
            let id = UUID().uuidString.lowercased()
            var exceededSize = false
            let saved = try store.createSharedTaskValidatingList(
                uid: currentUid,
                taskId: id,
                listId: listId,
                localOnly: localOnly,
                createdAt: TodoDateUtils.currentEpochMillis(from: now),
                nowIso: TodoDateUtils.iso8601NowString(from: now)
            ) { validatedListId in
                let json = TodoJson.buildNewTaskJson(
                    title: trimmed,
                    listId: validatedListId,
                    importance: important ? .high : .normal,
                    dueDateKey: todayKey,
                    noteText: noteText,
                    myDayDate: todayKey,
                    linkedResources: linked
                )
                guard TodoJson.fitsMutationPayloadLimit(json) else {
                    exceededSize = true
                    return nil
                }
                return json
            }
            if exceededSize {
                return "内容超过云同步单条大小限制"
            }
            guard saved != nil else { return "保存失败，请稍后重试" }
            TodoConfig.postExternalStoreChangeNotification()
            #if canImport(WidgetKit)
            WidgetCenter.shared.reloadAllTimelines()
            #endif
            extensionContext?.completeRequest(returningItems: nil)
            return nil
        } catch {
            return (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    private func extractSharedPayload() async -> (title: String, url: URL?) {
        guard let items = extensionContext?.inputItems as? [NSExtensionItem] else {
            return ("", nil)
        }
        var foundURL: URL?
        var foundText: String?
        var foundTitle: String?

        for item in items {
            if foundTitle == nil,
               let title = item.attributedTitle?.string.trimmingCharacters(in: .whitespacesAndNewlines),
               !title.isEmpty
            {
                foundTitle = title
            }
            if let attr = item.attributedContentText?.string.trimmingCharacters(in: .whitespacesAndNewlines), !attr.isEmpty {
                foundText = attr
            }
            for provider in item.attachments ?? [] {
                if foundURL == nil, provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                    if let url = await loadURL(from: provider) {
                        foundURL = url
                    }
                }
                if foundText == nil, provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
                    if let text = await loadText(from: provider) {
                        foundText = text
                    }
                }
            }
        }

        let title: String
        if let foundText, !foundText.isEmpty {
            title = foundText
        } else if let foundTitle, !foundTitle.isEmpty {
            title = foundTitle
        } else if let foundURL {
            title = foundURL.host ?? foundURL.absoluteString
        } else {
            title = ""
        }
        return (title, foundURL)
    }

    private func loadURL(from provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.url.identifier) { item, _ in
                if let url = item as? URL {
                    continuation.resume(returning: url)
                } else if let str = item as? String, let url = URL(string: str) {
                    continuation.resume(returning: url)
                } else {
                    continuation.resume(returning: nil)
                }
            }
        }
    }

    private func loadText(from provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.plainText.identifier) { item, _ in
                if let str = item as? String {
                    continuation.resume(returning: str.trimmingCharacters(in: .whitespacesAndNewlines))
                } else {
                    continuation.resume(returning: nil)
                }
            }
        }
    }
}

private struct ShareCaptureView: View {
    let sharedURL: URL?
    let lists: [TodoListItem]
    let onCancel: () -> Void
    let onSave: (_ title: String, _ listId: String?, _ important: Bool, _ addToToday: Bool) -> String?

    @State private var title: String
    @State private var selectedListId: String?
    @State private var important: Bool = false
    @State private var addToToday: Bool = true
    @State private var errorMessage: String?

    init(
        initialTitle: String,
        sharedURL: URL?,
        lists: [TodoListItem],
        initialError: String? = nil,
        onCancel: @escaping () -> Void,
        onSave: @escaping (_ title: String, _ listId: String?, _ important: Bool, _ addToToday: Bool) -> String?
    ) {
        _title = State(initialValue: initialTitle)
        self.sharedURL = sharedURL
        self.lists = lists
        self.onCancel = onCancel
        self.onSave = onSave
        _errorMessage = State(initialValue: initialError)
    }

    var body: some View {
        NavigationStack {
            Form {
                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }

                Section("待办内容") {
                    TextField("待办标题", text: $title, axis: .vertical)
                    if let sharedURL {
                        Label(sharedURL.absoluteString, systemImage: "link")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                }

                Section("归属与状态") {
                    Toggle(isOn: $addToToday) {
                        Label("添加到今天", systemImage: "sun.max")
                    }
                    .tint(.accentColor)

                    Toggle(isOn: $important) {
                        Label("标为重要", systemImage: "star")
                    }
                    .tint(.orange)

                    if !lists.isEmpty {
                        Picker(selection: $selectedListId) {
                            Text("收集箱").tag(Optional<String>.none)
                            ForEach(lists) { list in
                                Text(list.value.title).tag(Optional(list.id))
                            }
                        } label: {
                            Label("清单", systemImage: "list.bullet")
                        }
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("存为云待办")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消", action: onCancel)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        let err = onSave(title, selectedListId, important, addToToday)
                        if err == nil {
                            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                        }
                        errorMessage = err
                    }
                    .fontWeight(.semibold)
                    .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }
}
