import SwiftUI

private struct ChecklistDraftRow: Identifiable, Equatable {
    let id: String
    var item: TodoChecklistItem
}

struct TaskDetailSheet: View {
    let task: TodoTaskItem
    let lists: [TodoListItem]
    let onRequestNotificationPermission: () async -> Bool
    let onSave: (
        _ taskId: String,
        _ title: String?,
        _ completed: Bool?,
        _ important: Bool?,
        _ listId: OptionalPatch<String?>,
        _ dueDateKey: OptionalPatch<String?>,
        _ noteText: OptionalPatch<String?>,
        _ reminderDateTime: OptionalPatch<TodoDateTime?>,
        _ isReminderOn: OptionalPatch<Bool>,
        _ recurrence: OptionalPatch<TodoRecurrence?>,
        _ myDayDate: OptionalPatch<String?>,
        _ checklistItems: OptionalPatch<[TodoChecklistItem]>,
        _ checklistChanges: [TodoChecklistChange]
    ) -> String?
    let onDelete: (_ taskId: String) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openURL) private var openURL

    @State private var title: String
    @State private var completed: Bool
    @State private var important: Bool
    @State private var inMyDay: Bool
    @State private var selectedListId: String?
    @State private var selectedDueDate: String?
    @State private var reminderEnabled: Bool
    @State private var reminderDate: Date
    @State private var selectedRecurrencePreset: TodoRecurrencePreset
    @State private var noteText: String
    @State private var checklistRows: [ChecklistDraftRow]
    @State private var pendingChecklistChanges: [TodoChecklistChange] = []
    @State private var checklistFullArrayDirty = false
    @State private var newStepText: String = ""

    @State private var titleDirty = false
    @State private var completedDirty = false
    @State private var importantDirty = false
    @State private var myDayDirty = false
    @State private var listDirty = false
    @State private var dueDateDirty = false
    @State private var reminderDirty = false
    @State private var recurrenceDirty = false
    @State private var noteDirty = false

    @State private var showDatePicker = false
    @State private var pickerDate = Date()
    @State private var confirmDelete = false
    @State private var confirmDiscardChanges = false
    @State private var saveErrorMessage: String?
    @State private var notificationDeniedHint: String?

    private var hasUnsavedChanges: Bool {
        titleDirty || completedDirty || importantDirty || myDayDirty || listDirty ||
            dueDateDirty || reminderDirty || recurrenceDirty || noteDirty ||
            checklistFullArrayDirty || !pendingChecklistChanges.isEmpty
    }

    init(
        task: TodoTaskItem,
        lists: [TodoListItem],
        onRequestNotificationPermission: @escaping () async -> Bool = { true },
        onSave: @escaping (
            _ taskId: String,
            _ title: String?,
            _ completed: Bool?,
            _ important: Bool?,
            _ listId: OptionalPatch<String?>,
            _ dueDateKey: OptionalPatch<String?>,
            _ noteText: OptionalPatch<String?>,
            _ reminderDateTime: OptionalPatch<TodoDateTime?>,
            _ isReminderOn: OptionalPatch<Bool>,
            _ recurrence: OptionalPatch<TodoRecurrence?>,
            _ myDayDate: OptionalPatch<String?>,
            _ checklistItems: OptionalPatch<[TodoChecklistItem]>,
            _ checklistChanges: [TodoChecklistChange]
        ) -> String?,
        onDelete: @escaping (_ taskId: String) -> Void
    ) {
        self.task = task
        self.lists = lists
        self.onRequestNotificationPermission = onRequestNotificationPermission
        self.onSave = onSave
        self.onDelete = onDelete
        _title = State(initialValue: task.value.title)
        _completed = State(initialValue: task.value.isCompleted)
        _important = State(initialValue: task.value.isImportant)
        _inMyDay = State(initialValue: task.value.isInMyDay())
        _selectedListId = State(initialValue: task.value.listId)
        _selectedDueDate = State(initialValue: task.value.dueDateKey)
        _reminderEnabled = State(initialValue: task.value.isReminderOn && task.value.reminderDateTime != nil)
        let parsedReminder = TodoDateUtils.parseLocalDateTime(task.value.reminderDateTime)
            ?? Calendar.current.date(byAdding: .hour, value: 1, to: Date())
            ?? Date()
        _reminderDate = State(initialValue: parsedReminder)
        _selectedRecurrencePreset = State(initialValue: task.value.recurrence?.preset ?? .none)
        _noteText = State(initialValue: TodoJson.extractPlainTextNote(task.value.body))
        _checklistRows = State(initialValue: Self.buildDraftRows(from: task.value.checklistItems, preserving: []))
    }

    var body: some View {
        NavigationStack {
            Form {
                if let saveErrorMessage {
                    Section {
                        Text(saveErrorMessage)
                            .font(.caption)
                            .foregroundStyle(TodoColors.overdueRed)
                    }
                }

                Section {
                    HStack(alignment: .top, spacing: 12) {
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            completed.toggle()
                            completedDirty = true
                        } label: {
                            Image(systemName: completed ? "checkmark.circle.fill" : "circle")
                                .font(.title2)
                                .foregroundStyle(completed ? TodoColors.accent(for: colorScheme) : .secondary)
                                .frame(minWidth: 36, minHeight: 36)
                        }
                        .buttonStyle(.plain)

                        TextField("待办标题", text: $title, axis: .vertical)
                            .font(.headline)
                            .onChange(of: title) { _, _ in
                                titleDirty = true
                                saveErrorMessage = nil
                            }

                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            important.toggle()
                            importantDirty = true
                        } label: {
                            Image(systemName: important ? "star.fill" : "star")
                                .font(.title3)
                                .foregroundStyle(important ? TodoColors.importantAmber : .secondary)
                                .frame(minWidth: 36, minHeight: 36)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.vertical, 2)

                    Toggle(isOn: Binding(
                        get: { inMyDay },
                        set: { next in
                            inMyDay = next
                            myDayDirty = true
                        }
                    )) {
                        Label("添加到我的一天", systemImage: "sun.max")
                    }
                    .tint(TodoColors.accent(for: colorScheme))
                }

                Section {
                    if !checklistRows.isEmpty {
                        let done = checklistRows.filter(\.item.isChecked).count
                        ProgressView(value: Double(done), total: Double(checklistRows.count))
                            .tint(TodoColors.accent(for: colorScheme))
                    }

                    ForEach(checklistRows) { row in
                        let item = row.item
                        HStack(spacing: 10) {
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                guard let index = checklistRows.firstIndex(where: { $0.id == row.id }) else { return }
                                checklistRows[index].item.isChecked.toggle()
                                if let stepId = item.id?.trimmingCharacters(in: .whitespacesAndNewlines), !stepId.isEmpty {
                                    if !checklistFullArrayDirty {
                                        pendingChecklistChanges.append(.setChecked(id: stepId, isChecked: checklistRows[index].item.isChecked))
                                    }
                                } else {
                                    checklistFullArrayDirty = true
                                    pendingChecklistChanges.removeAll()
                                }
                            } label: {
                                Image(systemName: item.isChecked ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(item.isChecked ? TodoColors.accent(for: colorScheme) : .secondary)
                                    .frame(minWidth: 30, minHeight: 30)
                            }
                            .buttonStyle(.plain)

                            Text(item.displayName)
                                .strikethrough(item.isChecked, color: .secondary)
                                .foregroundStyle(item.isChecked ? .secondary : .primary)

                            Spacer()

                            Button(role: .destructive) {
                                guard let index = checklistRows.firstIndex(where: { $0.id == row.id }) else { return }
                                let removed = checklistRows.remove(at: index).item
                                if let stepId = removed.id?.trimmingCharacters(in: .whitespacesAndNewlines), !stepId.isEmpty {
                                    if !checklistFullArrayDirty {
                                        pendingChecklistChanges.append(.removed(id: stepId))
                                    }
                                } else {
                                    checklistFullArrayDirty = true
                                    pendingChecklistChanges.removeAll()
                                }
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .foregroundStyle(.tertiary)
                                    .frame(minWidth: 30, minHeight: 30)
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    HStack {
                        TextField("添加子步骤…", text: $newStepText)
                            .submitLabel(.done)
                            .onSubmit {
                                addStep()
                            }
                        Button("添加") {
                            addStep()
                        }
                        .disabled(newStepText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                } header: {
                    HStack {
                        Text("子步骤")
                        Spacer()
                        if !checklistRows.isEmpty {
                            Text("\(checklistRows.filter(\.item.isChecked).count)/\(checklistRows.count)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                }

                Section("提醒与重复") {
                    Toggle(isOn: Binding(
                        get: { reminderEnabled },
                        set: { enabled in
                            reminderEnabled = enabled
                            reminderDirty = true
                            if enabled {
                                Task {
                                    let granted = await onRequestNotificationPermission()
                                    if !granted {
                                        notificationDeniedHint = "未获得系统通知权限，可在系统「设置」中开启提醒通知。"
                                    } else {
                                        notificationDeniedHint = nil
                                    }
                                }
                            }
                        }
                    )) {
                        Label("提醒我", systemImage: "bell")
                    }
                    .tint(TodoColors.accent(for: colorScheme))

                    if let notificationDeniedHint {
                        Text(notificationDeniedHint)
                            .font(.caption)
                            .foregroundStyle(TodoColors.importantAmber)
                    }

                    if reminderEnabled {
                        let eveningPreset = TodoDateUtils.nextEveningReminderPreset()
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                reminderQuickChip("1小时后") {
                                    Date().addingTimeInterval(3600)
                                }
                                reminderQuickChip(eveningPreset.label) {
                                    TodoDateUtils.nextEveningReminderPreset().date
                                }
                                reminderQuickChip("明早 09:00") {
                                    presetTime(daysFromToday: 1, hour: 9, minute: 0)
                                }
                            }
                        }
                        .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 8, trailing: 16))

                        DatePicker(
                            "提醒时间",
                            selection: Binding(
                                get: { reminderDate },
                                set: { next in
                                    reminderDate = next
                                    reminderDirty = true
                                }
                            ),
                            displayedComponents: [.date, .hourAndMinute]
                        )
                    }

                    Picker("重复", selection: Binding(
                        get: { selectedRecurrencePreset },
                        set: { next in
                            selectedRecurrencePreset = next
                            recurrenceDirty = true
                            if next != .none && selectedDueDate == nil {
                                selectedDueDate = TodoDateUtils.todayKey()
                                dueDateDirty = true
                            }
                        }
                    )) {
                        ForEach(TodoRecurrencePreset.allCases) { preset in
                            Text(preset.label).tag(preset)
                        }
                    }

                    if !recurrenceDirty,
                       let existingRecurrence = task.value.recurrence,
                       existingRecurrence.preset == .none
                    {
                        HStack {
                            Text("自定义：\(existingRecurrence.displayLabel)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button("清除重复", role: .destructive) {
                                selectedRecurrencePreset = .none
                                recurrenceDirty = true
                            }
                            .font(.caption)
                        }
                    }
                }

                Section("截止日期") {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            dateQuickChip(label: "今天", key: TodoDateUtils.todayKey())
                            dateQuickChip(label: "明天", key: TodoDateUtils.tomorrowKey())
                            dateQuickChip(label: "下周一", key: TodoDateUtils.nextMondayKey())
                            if selectedDueDate != nil {
                                Button("清除", role: .destructive) {
                                    selectedDueDate = nil
                                    dueDateDirty = true
                                }
                                .font(.caption.weight(.medium))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(Color(.secondarySystemBackground), in: Capsule())
                            }
                        }
                    }
                    .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))

                    Button {
                        if let key = selectedDueDate, let existing = TodoDateUtils.date(fromKey: key) {
                            pickerDate = existing
                        } else {
                            pickerDate = Date()
                        }
                        showDatePicker.toggle()
                    } label: {
                        HStack {
                            Label("选择具体日期", systemImage: "calendar")
                            Spacer()
                            if let display = TodoDateUtils.formatDueDisplay(selectedDueDate) {
                                Text(display.label)
                                    .foregroundStyle(.secondary)
                            } else {
                                Text("未设置")
                                    .foregroundStyle(.tertiary)
                            }
                        }
                    }

                    if showDatePicker {
                        DatePicker(
                            "截止日期",
                            selection: $pickerDate,
                            displayedComponents: .date
                        )
                        .datePickerStyle(.graphical)
                        .onChange(of: pickerDate) { _, newDate in
                            selectedDueDate = TodoDateUtils.dateKey(from: newDate)
                            dueDateDirty = true
                        }
                    }
                }

                Section("所属清单") {
                    Picker("清单", selection: Binding(
                        get: { selectedListId },
                        set: { newVal in
                            selectedListId = newVal
                            listDirty = true
                        }
                    )) {
                        Text("收集箱（无清单）").tag(Optional<String>.none)
                        ForEach(lists) { list in
                            Text(list.value.title).tag(Optional(list.id))
                        }
                    }
                }

                Section("备注") {
                    TextEditor(text: $noteText)
                        .frame(minHeight: 110)
                        .onChange(of: noteText) { _, _ in
                            noteDirty = true
                            saveErrorMessage = nil
                        }
                }

                if !task.value.safeLinkedResources.isEmpty {
                    Section("关联链接") {
                        ForEach(Array(task.value.safeLinkedResources.enumerated()), id: \.offset) { _, resource in
                            if let url = resource.safeHttpsURL {
                                Button {
                                    openURL(url)
                                } label: {
                                    HStack {
                                        Label(
                                            resource.displayName ?? resource.applicationName ?? url.host ?? url.absoluteString,
                                            systemImage: "link"
                                        )
                                        Spacer()
                                        Image(systemName: "arrow.up.right.square")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                            }
                        }
                    }
                }

                Section {
                    Button("删除待办", role: .destructive) {
                        confirmDelete = true
                    }
                }
            }
            .navigationTitle("待办详情")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") {
                        if hasUnsavedChanges {
                            confirmDiscardChanges = true
                        } else {
                            dismiss()
                        }
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        commitAndDismiss()
                    }
                    .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .interactiveDismissDisabled(hasUnsavedChanges)
            .onChange(of: task) { _, latest in
                if !titleDirty { title = latest.value.title }
                if !completedDirty { completed = latest.value.isCompleted }
                if !importantDirty { important = latest.value.isImportant }
                if !myDayDirty { inMyDay = latest.value.isInMyDay() }
                if !listDirty { selectedListId = latest.value.listId }
                if !dueDateDirty { selectedDueDate = latest.value.dueDateKey }
                if !reminderDirty {
                    reminderEnabled = latest.value.isReminderOn && latest.value.reminderDateTime != nil
                    if let parsed = TodoDateUtils.parseLocalDateTime(latest.value.reminderDateTime) {
                        reminderDate = parsed
                    }
                }
                if !recurrenceDirty {
                    selectedRecurrencePreset = latest.value.recurrence?.preset ?? .none
                }
                if !noteDirty { noteText = TodoJson.extractPlainTextNote(latest.value.body) }
                // Merge pending local checklist edits on top of latest server/local checklist unless full array draft is active
                if !checklistFullArrayDirty {
                    let merged = TodoRepository.applyChecklistChanges(pendingChecklistChanges, to: latest.value.checklistItems)
                    checklistRows = Self.buildDraftRows(from: merged, preserving: checklistRows)
                }
            }
            .confirmationDialog("确定删除这条待办？", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("删除", role: .destructive) {
                    onDelete(task.id)
                    dismiss()
                }
                Button("取消", role: .cancel) {}
            }
            .confirmationDialog("放弃未保存的修改？", isPresented: $confirmDiscardChanges, titleVisibility: .visible) {
                Button("放弃修改", role: .destructive) {
                    dismiss()
                }
                Button("继续编辑", role: .cancel) {}
            }
        }
    }

    @ViewBuilder
    private func dateQuickChip(label: String, key: String) -> some View {
        let selected = (selectedDueDate == key)
        Button {
            selectedDueDate = selected ? nil : key
            dueDateDirty = true
        } label: {
            Text(label)
                .font(.caption.weight(.medium))
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(
                    selected ? TodoColors.accent(for: colorScheme).opacity(0.16) : Color(.secondarySystemBackground),
                    in: Capsule()
                )
        }
        .foregroundStyle(selected ? TodoColors.accent(for: colorScheme) : .primary)
    }

    @ViewBuilder
    private func reminderQuickChip(_ label: String, dateProvider: @escaping () -> Date) -> some View {
        Button {
            reminderDate = dateProvider()
            reminderDirty = true
        } label: {
            Text(label)
                .font(.caption.weight(.medium))
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Color(.secondarySystemBackground), in: Capsule())
        }
        .foregroundStyle(.primary)
    }

    private func presetTime(daysFromToday: Int, hour: Int, minute: Int) -> Date {
        let cal = TodoDateUtils.gregorianCalendar()
        let base = cal.date(byAdding: .day, value: daysFromToday, to: TodoDateUtils.startOfLocalDay(calendar: cal)) ?? Date()
        var comps = cal.dateComponents([.year, .month, .day], from: base)
        comps.hour = hour
        comps.minute = minute
        comps.second = 0
        return cal.date(from: comps) ?? Date()
    }

    private func addStep() {
        let trimmed = newStepText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let stepId = UUID().uuidString.lowercased()
        let step = TodoChecklistItem(
            id: stepId,
            displayName: trimmed,
            isChecked: false
        )
        checklistRows.append(ChecklistDraftRow(id: stepId, item: step))
        if !checklistFullArrayDirty {
            pendingChecklistChanges.append(.added(step))
        }
        newStepText = ""
    }

    private static func buildDraftRows(
        from items: [TodoChecklistItem],
        preserving existing: [ChecklistDraftRow]
    ) -> [ChecklistDraftRow] {
        items.enumerated().map { index, item in
            let explicitId = item.id?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let explicitId, !explicitId.isEmpty {
                return ChecklistDraftRow(id: explicitId, item: item)
            }
            if index < existing.count,
               existing[index].item.id?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false
            {
                return ChecklistDraftRow(id: existing[index].id, item: item)
            }
            return ChecklistDraftRow(id: UUID().uuidString.lowercased(), item: item)
        }
    }

    private func commitAndDismiss() {
        guard hasUnsavedChanges else {
            dismiss()
            return
        }

        let reminderPatch: OptionalPatch<TodoDateTime?> = if reminderDirty {
            reminderEnabled ? .set(TodoDateUtils.encodeLocalReminderDateTime(reminderDate)) : .set(nil)
        } else {
            .unchanged
        }
        let isReminderOnPatch: OptionalPatch<Bool> = reminderDirty ? .set(reminderEnabled) : .unchanged
        let recurrencePatch: OptionalPatch<TodoRecurrence?> = if recurrenceDirty {
            .set(TodoRecurrenceEngine.buildRecurrence(preset: selectedRecurrencePreset, baseDateKey: selectedDueDate))
        } else {
            .unchanged
        }
        let myDayPatch: OptionalPatch<String?> = if myDayDirty {
            .set(inMyDay ? TodoDateUtils.todayKey() : nil)
        } else {
            .unchanged
        }

        let fullChecklistPatch: OptionalPatch<[TodoChecklistItem]> = checklistFullArrayDirty ? .set(checklistRows.map(\.item)) : .unchanged
        let deltaChanges: [TodoChecklistChange] = checklistFullArrayDirty ? [] : pendingChecklistChanges

        if let error = onSave(
            task.id,
            titleDirty ? title : nil,
            completedDirty ? completed : nil,
            importantDirty ? important : nil,
            listDirty ? .set(selectedListId) : .unchanged,
            dueDateDirty ? .set(selectedDueDate) : .unchanged,
            noteDirty ? .set(noteText) : .unchanged,
            reminderPatch,
            isReminderOnPatch,
            recurrencePatch,
            myDayPatch,
            fullChecklistPatch,
            deltaChanges
        ) {
            saveErrorMessage = error
            return
        }
        dismiss()
    }
}
