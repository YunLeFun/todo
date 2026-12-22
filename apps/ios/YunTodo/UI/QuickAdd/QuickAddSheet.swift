import SwiftUI

struct QuickAddSheet: View {
    let container: TodoAppContainer
    let lists: [TodoListItem]
    let defaultListId: String?
    let onCreate: (
        _ title: String,
        _ listId: String?,
        _ important: Bool,
        _ dueDateKey: String?,
        _ myDayDate: String?,
        _ noteText: String?
    ) -> String?

    @Environment(\.dismiss) private var dismiss

    @State private var title: String = ""
    @State private var noteText: String = ""
    @State private var important: Bool = false
    @State private var addToMyDay: Bool = true
    @State private var dueDateKey: String? = TodoDateUtils.todayKey()
    @State private var selectedListId: String?
    @State private var errorMessage: String?
    @State private var selectedDetent: PresentationDetent = .medium
    @FocusState private var isTitleFocused: Bool

    init(
        container: TodoAppContainer,
        lists: [TodoListItem],
        defaultListId: String? = nil,
        onCreate: @escaping (
            _ title: String,
            _ listId: String?,
            _ important: Bool,
            _ dueDateKey: String?,
            _ myDayDate: String?,
            _ noteText: String?
        ) -> String?
    ) {
        self.container = container
        self.lists = lists
        self.defaultListId = defaultListId
        self.onCreate = onCreate
        _selectedListId = State(initialValue: defaultListId)
    }

    var body: some View {
        NavigationStack {
            Form {
                if let errorMessage {
                    Section {
                        TodoInlineNotice(message: errorMessage)
                            .listRowInsets(EdgeInsets())
                            .listRowBackground(Color.clear)
                    }
                }

                Section("待办内容") {
                    NavigationLink {
                        SmartAddView(container: container, text: title, origin: selectedListId.map { .personal(.customList($0)) }, showsCancelButton: false) { dismiss() }
                            .onAppear { selectedDetent = .large }
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "sparkles")
                                .foregroundStyle(TodoColors.accent)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("智能添加")
                                    .font(.subheadline.weight(.medium))
                                Text("文字、语音或图片，自动拆分为待办")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    TextField("准备做什么？", text: $title, axis: .vertical)
                        .font(.headline)
                        .lineLimit(1...4)
                        .focused($isTitleFocused)
                        .submitLabel(.done)
                        .onChange(of: title) { _, _ in errorMessage = nil }
                        .onSubmit { submit() }
                    TextField("备注（可选）", text: $noteText, axis: .vertical)
                        .font(.subheadline)
                        .onChange(of: noteText) { _, _ in errorMessage = nil }
                }

                Section("快捷属性") {
                    Toggle(isOn: $addToMyDay) {
                        Label("添加到我的一天", systemImage: "sun.max")
                    }
                    .tint(TodoColors.accent)

                    Toggle(isOn: $important) {
                        Label("标为重要", systemImage: "star")
                    }
                    .tint(TodoColors.importantAmber)

                    Picker(selection: $dueDateKey) {
                        Text("无日期").tag(Optional<String>.none)
                        Text("今天").tag(Optional(TodoDateUtils.todayKey()))
                        Text("明天").tag(Optional(TodoDateUtils.tomorrowKey()))
                        Text("下周一").tag(Optional(TodoDateUtils.nextMondayKey()))
                    } label: {
                        Label("截止日期", systemImage: "calendar")
                    }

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
            .navigationTitle("快速添加")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("添加") {
                        submit()
                    }
                    .fontWeight(.semibold)
                    .tint(TodoColors.accent)
                    .disabled(!canSubmit)
                }
            }
            .onAppear {
                isTitleFocused = true
            }
        }
        .presentationDetents([.medium, .large], selection: $selectedDetent)
        .presentationDragIndicator(.visible)
    }

    private var canSubmit: Bool {
        !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func submit() {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        TodoFeedbackEngine.shared.playMediumTap()
        let myDayDate = addToMyDay ? TodoDateUtils.todayKey() : nil
        if let err = onCreate(trimmed, selectedListId, important, dueDateKey, myDayDate, noteText.isEmpty ? nil : noteText) {
            errorMessage = err
            return
        }
        dismiss()
    }
}
