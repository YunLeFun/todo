import SwiftUI

struct QuickAddSheet: View {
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
    @Environment(\.colorScheme) private var colorScheme

    @State private var title: String = ""
    @State private var noteText: String = ""
    @State private var important: Bool = false
    @State private var addToMyDay: Bool = true
    @State private var dueDateKey: String? = TodoDateUtils.todayKey()
    @State private var selectedListId: String?
    @State private var errorMessage: String?
    @FocusState private var isTitleFocused: Bool

    init(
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
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(TodoColors.overdueRed)
                    }
                }

                Section("待办内容") {
                    TextField("准备做什么？", text: $title, axis: .vertical)
                        .focused($isTitleFocused)
                        .submitLabel(.done)
                        .onChange(of: title) { _, _ in errorMessage = nil }
                        .onSubmit { submit() }
                    TextField("备注（可选）", text: $noteText, axis: .vertical)
                        .foregroundStyle(.secondary)
                        .onChange(of: noteText) { _, _ in errorMessage = nil }
                }

                Section("快捷属性") {
                    Toggle("添加到我的一天", isOn: $addToMyDay)
                        .tint(TodoColors.accent(for: colorScheme))

                    Toggle("标为重要", isOn: $important)
                        .tint(TodoColors.importantAmber)

                    Picker("截止日期", selection: $dueDateKey) {
                        Text("无日期").tag(Optional<String>.none)
                        Text("今天").tag(Optional(TodoDateUtils.todayKey()))
                        Text("明天").tag(Optional(TodoDateUtils.tomorrowKey()))
                        Text("下周一").tag(Optional(TodoDateUtils.nextMondayKey()))
                    }

                    if !lists.isEmpty {
                        Picker("清单", selection: $selectedListId) {
                            Text("收集箱").tag(Optional<String>.none)
                            ForEach(lists) { list in
                                Text(list.value.title).tag(Optional(list.id))
                            }
                        }
                    }
                }
            }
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
                    .tint(TodoColors.accent(for: colorScheme))
                    .disabled(!canSubmit)
                }
            }
            .onAppear {
                isTitleFocused = true
            }
        }
        .presentationDetents([.medium, .large])
    }

    private var canSubmit: Bool {
        !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func submit() {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        let myDayDate = addToMyDay ? TodoDateUtils.todayKey() : nil
        if let err = onCreate(trimmed, selectedListId, important, dueDateKey, myDayDate, noteText.isEmpty ? nil : noteText) {
            errorMessage = err
            return
        }
        dismiss()
    }
}
