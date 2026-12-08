import SwiftUI

private struct ChecklistDraftRow: Identifiable, Equatable {
    let id: String
    var item: TodoChecklistItem
}

struct TaskDetailSheet: View {
    let task: TodoTaskItem
    let lists: [TodoListItem]
    let onRequestNotificationPermission: () async -> Bool
    let onToggleCompleteImmediate: ((_ taskId: String, _ completed: Bool) -> Bool)?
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
    @State private var checklistCelebrationTriggers: [String: Int] = [:]

    private var hasUnsavedChanges: Bool {
        titleDirty || completedDirty || importantDirty || myDayDirty || listDirty ||
            dueDateDirty || reminderDirty || recurrenceDirty || noteDirty ||
            checklistFullArrayDirty || !pendingChecklistChanges.isEmpty
    }

    init(
        task: TodoTaskItem,
        lists: [TodoListItem],
        onRequestNotificationPermission: @escaping () async -> Bool = { true },
        onToggleCompleteImmediate: ((_ taskId: String, _ completed: Bool) -> Bool)? = nil,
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
        self.onToggleCompleteImmediate = onToggleCompleteImmediate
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
                    HStack(alignment: .top, spacing: 8) {
                        TaskCompletionCheckbox(
                            isCompleted: completed,
                            accentColor: TodoColors.accent,
                            size: 24,
                            hitTargetSize: 44,
                            isImportant: important,
                            celebrationStyle: .firework,
                            triggersCelebrationOnTap: onToggleCompleteImmediate != nil,
                            accessibilityLabel: title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "待办完成状态" : title
                        ) {
                            let nextCompleted = !completed
                            if let onToggleCompleteImmediate {
                                if nextCompleted {
                                    TodoFeedbackEngine.shared.playTaskCompleted()
                                } else {
                                    TodoFeedbackEngine.shared.playTaskUncompleted()
                                }
                                completed = nextCompleted
                                if onToggleCompleteImmediate(task.id, nextCompleted) {
                                    completedDirty = false
                                    AccessibilityNotification.Announcement(
                                        nextCompleted ? "已完成「\(title)」" : "已恢复未完成"
                                    ).post()
                                } else {
                                    completed = !nextCompleted
                                    saveErrorMessage = "账号状态已变更，无法更新完成状态"
                                }
                            } else {
                                completed = nextCompleted
                                completedDirty = true
                            }
                        }

                        TextField("待办标题", text: $title, axis: .vertical)
                            .font(.headline)
                            .padding(.vertical, 8)
                            .onChange(of: title) { _, _ in
                                titleDirty = true
                                saveErrorMessage = nil
                            }

                        Button {
                            TodoFeedbackEngine.shared.playLightTap()
                            important.toggle()
                            importantDirty = true
                        } label: {
                            Image(systemName: important ? "star.fill" : "star")
                                .font(.title3)
                                .foregroundStyle(important ? TodoColors.importantAmber : .secondary)
                                .contentTransition(.symbolEffect(.replace))
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel(important ? "取消重要" : "标为重要")
                    }
                    .listRowInsets(EdgeInsets(top: 6, leading: 8, bottom: 6, trailing: 8))

                    Toggle(isOn: Binding(
                        get: { inMyDay },
                        set: { next in
                            inMyDay = next
                            myDayDirty = true
                        }
                    )) {
                        Label("添加到我的一天", systemImage: "sun.max")
                    }
                    .tint(TodoColors.accent)
                }

                Section {
                    if !checklistRows.isEmpty {
                        let done = checklistRows.filter(\.item.isChecked).count
                        ProgressView(value: Double(done), total: Double(checklistRows.count))
                            .tint(TodoColors.accent)
                            .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
                    }

                    ForEach(checklistRows) { row in
                        let item = row.item
                        HStack(spacing: 10) {
                            TaskCompletionCheckbox(
                                isCompleted: item.isChecked,
                                accentColor: TodoColors.accent,
                                size: 20,
                                hitTargetSize: 32,
                                celebrationStyle: .subtle,
                                celebrationTrigger: checklistCelebrationTriggers[row.id, default: 0],
                                accessibilityLabel: item.displayName
                            ) {
                                toggleChecklistRow(row)
                            }

                            Button {
                                if !item.isChecked {
                                    checklistCelebrationTriggers[row.id, default: 0] += 1
                                }
                                toggleChecklistRow(row)
                            } label: {
                                Text(item.displayName)
                                    .strikethrough(item.isChecked, color: .secondary)
                                    .foregroundStyle(item.isChecked ? .secondary : .primary)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.borderless)
                            .tint(.primary)

                            Button(role: .destructive) {
                                removeChecklistRow(row)
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .foregroundStyle(.tertiary)
                                    .frame(minWidth: 32, minHeight: 32)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.borderless)
                            .accessibilityLabel("删除子步骤「\(item.displayName)」")
                        }
                    }
                    .onDelete { offsets in
                        for index in offsets.sorted(by: >) {
                            guard checklistRows.indices.contains(index) else { continue }
                            removeChecklistRow(checklistRows[index])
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
                        .buttonStyle(.borderless)
                        .disabled(newStepText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                } header: {
                    HStack {
                        Text("子步骤")
                        Spacer()
                        if !checklistRows.isEmpty {
                            Text("\(checklistRows.filter(\.item.isChecked).count)/\(checklistRows.count)")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }
                    .textCase(nil)
                }

                Section("提醒与重复") {
                    Toggle(isOn: Binding(
                        get: { reminderEnabled },
                        set: { enabled in
                            withAnimation(.snappy) {
                                reminderEnabled = enabled
                            }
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
                    .tint(TodoColors.accent)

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
                            .padding(.horizontal, 16)
                        }
                        .listRowInsets(EdgeInsets(top: 8, leading: 0, bottom: 8, trailing: 0))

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

                    Picker(selection: Binding(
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
                    } label: {
                        Label("重复", systemImage: "repeat")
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
                            .buttonStyle(.borderless)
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
                                    TodoFeedbackEngine.shared.playLightTap()
                                    selectedDueDate = nil
                                    dueDateDirty = true
                                }
                                .buttonStyle(.borderless)
                                .font(.caption.weight(.medium))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(Color(.secondarySystemBackground), in: Capsule())
                            }
                        }
                        .padding(.horizontal, 16)
                    }
                    .listRowInsets(EdgeInsets(top: 8, leading: 0, bottom: 8, trailing: 0))

                    Button {
                        if let key = selectedDueDate, let existing = TodoDateUtils.date(fromKey: key) {
                            pickerDate = existing
                        } else {
                            pickerDate = Date()
                        }
                        withAnimation(.snappy) {
                            showDatePicker.toggle()
                        }
                    } label: {
                        HStack {
                            Label("选择具体日期", systemImage: "calendar")
                                .foregroundStyle(.primary)
                            Spacer()
                            if let display = TodoDateUtils.formatDueDisplay(selectedDueDate) {
                                Text(display.label)
                                    .foregroundStyle(.secondary)
                            } else {
                                Text("未设置")
                                    .foregroundStyle(.tertiary)
                            }
                            Image(systemName: showDatePicker ? "chevron.down" : "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.tertiary)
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
                    Picker(selection: Binding(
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
                    } label: {
                        Label("清单", systemImage: "list.bullet")
                    }
                }

                Section("备注") {
                    TextEditor(text: $noteText)
                        .scrollContentBackground(.hidden)
                        .frame(minHeight: 110)
                        .overlay(alignment: .topLeading) {
                            if noteText.isEmpty {
                                Text("添加备注…")
                                    .foregroundStyle(.tertiary)
                                    .padding(.top, 8)
                                    .padding(.leading, 5)
                                    .allowsHitTesting(false)
                            }
                        }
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
                                        .foregroundStyle(.primary)
                                        .lineLimit(1)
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
                    .frame(maxWidth: .infinity, alignment: .center)
                }
            }
            .scrollDismissesKeyboard(.interactively)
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
                    .fontWeight(.semibold)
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
        .completionFireworksHost()
        .presentationDragIndicator(.visible)
        .onAppear {
            TodoFeedbackEngine.shared.prepare()
        }
    }

    @ViewBuilder
    private func dateQuickChip(label: String, key: String) -> some View {
        let selected = (selectedDueDate == key)
        Button {
            TodoFeedbackEngine.shared.playLightTap()
            selectedDueDate = selected ? nil : key
            dueDateDirty = true
        } label: {
            Text(label)
                .font(.caption.weight(.medium))
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(
                    selected ? TodoColors.accent.opacity(0.16) : Color(.secondarySystemBackground),
                    in: Capsule()
                )
        }
        .buttonStyle(.borderless)
        .foregroundStyle(selected ? TodoColors.accent : .primary)
    }

    @ViewBuilder
    private func reminderQuickChip(_ label: String, dateProvider: @escaping () -> Date) -> some View {
        Button {
            TodoFeedbackEngine.shared.playLightTap()
            reminderDate = dateProvider()
            reminderDirty = true
        } label: {
            Text(label)
                .font(.caption.weight(.medium))
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Color(.secondarySystemBackground), in: Capsule())
        }
        .buttonStyle(.borderless)
        .foregroundStyle(.primary)
    }

    private func toggleChecklistRow(_ row: ChecklistDraftRow) {
        guard let index = checklistRows.firstIndex(where: { $0.id == row.id }) else { return }
        let isNowChecked: Bool = withAnimation(.easeInOut(duration: 0.2)) {
            checklistRows[index].item.isChecked.toggle()
            return checklistRows[index].item.isChecked
        }
        if isNowChecked {
            TodoFeedbackEngine.shared.playSubtaskCompleted()
        } else {
            TodoFeedbackEngine.shared.playSubtaskUncompleted()
        }
        if let stepId = row.item.id?.trimmingCharacters(in: .whitespacesAndNewlines), !stepId.isEmpty {
            if !checklistFullArrayDirty {
                pendingChecklistChanges.append(.setChecked(id: stepId, isChecked: isNowChecked))
            }
        } else {
            checklistFullArrayDirty = true
            pendingChecklistChanges.removeAll()
        }
    }

    private func removeChecklistRow(_ row: ChecklistDraftRow) {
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
        TodoFeedbackEngine.shared.playLightTap()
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
        if onToggleCompleteImmediate == nil && completedDirty {
            if completed {
                TodoFeedbackEngine.shared.playTaskCompleted()
            } else {
                TodoFeedbackEngine.shared.playTaskUncompleted()
            }
        }
        dismiss()
    }
}
