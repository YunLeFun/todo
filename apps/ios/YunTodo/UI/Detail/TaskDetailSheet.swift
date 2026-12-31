import PhotosUI
import SwiftUI

private struct ChecklistDraftRow: Identifiable, Equatable {
    let id: String
    var item: TodoChecklistItem
}

struct TaskDetailSheet: View {
    let task: TodoTaskItem
    let lists: [TodoListItem]
    let availableTags: [String]
    let onRequestNotificationPermission: () async -> Bool
    let onToggleCompleteImmediate: ((_ taskId: String, _ completed: Bool) -> Bool)?
    var attachmentManager: TodoAttachmentManager? = nil
    var isAuthenticated: Bool = false
    var attachmentsEnabled: Bool = false
    var onUploadAttachment: ((_ taskId: String, _ data: Data, _ filename: String) async -> Bool)? = nil
    var onDeleteAttachment: ((_ taskId: String, _ attachmentId: String) async -> Bool)? = nil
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
        _ reminders: OptionalPatch<[TodoReminderEntry]>,
        _ recurrence: OptionalPatch<TodoRecurrence?>,
        _ myDayDate: OptionalPatch<String?>,
        _ checklistItems: OptionalPatch<[TodoChecklistItem]>,
        _ checklistChanges: [TodoChecklistChange],
        _ tags: OptionalPatch<[String]>
    ) -> String?
    let onDelete: (_ taskId: String) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    private enum FocusField: Hashable {
        case title
        case note
        case step(String)
    }

    @FocusState private var focusedField: FocusField?

    @State private var title: String
    @State private var lastSyncedTitle: String
    @State private var completed: Bool
    @State private var important: Bool
    @State private var inMyDay: Bool
    @State private var selectedListId: String?
    @State private var selectedDueDate: String?
    @State private var reminderEnabled: Bool
    @State private var reminderDate: Date
    @State private var reminderEntries: [TodoReminderEntry]
    @State private var selectedRecurrence: TodoRecurrence?
    @State private var tags: [String]
    @State private var newTagText: String = ""
    @State private var noteText: String
    @State private var lastSyncedNote: String
    @State private var checklistRows: [ChecklistDraftRow]
    @State private var checklistBaseIds: Set<String>
    @State private var pendingChecklistChanges: [TodoChecklistChange] = []
    @State private var checklistFullArrayDirty = false
    @State private var newStepText: String = ""

    @State private var titleDirty = false
    @State private var noteDirty = false
    @State private var isSyncingFromTask = false
    @State private var textSaveTask: Task<Void, Never>?
    @State private var didDelete = false
    @State private var didFlushOnClose = false

    @State private var showDatePicker = false
    @State private var pickerDate = Date()
    @State private var showCustomRecurrenceEditor = false
    @State private var customRecurrenceUnit: TodoCustomRecurrenceUnit = .weekly
    @State private var customRecurrenceInterval: Int = 1
    @State private var customRecurrenceDays: Set<String> = ["monday"]
    @State private var customRecurrenceEndMode: TodoCustomRecurrenceEndMode = .noEnd
    @State private var customRecurrenceEndDate: Date = Date()
    @State private var customRecurrenceCount: Int = 5
    @State private var confirmDelete = false
    @State private var saveErrorMessage: String?
    @State private var notificationDeniedHint: String?
    @State private var stepNameDrafts: [String: String] = [:]
    @State private var selectedPhotoItem: PhotosPickerItem?
    @State private var attachmentLoadError: String?

    init(
        task: TodoTaskItem,
        lists: [TodoListItem],
        availableTags: [String] = [],
        onRequestNotificationPermission: @escaping () async -> Bool = { true },
        onToggleCompleteImmediate: ((_ taskId: String, _ completed: Bool) -> Bool)? = nil,
        attachmentManager: TodoAttachmentManager? = nil,
        isAuthenticated: Bool = false,
        attachmentsEnabled: Bool = false,
        onUploadAttachment: ((_ taskId: String, _ data: Data, _ filename: String) async -> Bool)? = nil,
        onDeleteAttachment: ((_ taskId: String, _ attachmentId: String) async -> Bool)? = nil,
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
            _ reminders: OptionalPatch<[TodoReminderEntry]>,
            _ recurrence: OptionalPatch<TodoRecurrence?>,
            _ myDayDate: OptionalPatch<String?>,
            _ checklistItems: OptionalPatch<[TodoChecklistItem]>,
            _ checklistChanges: [TodoChecklistChange],
            _ tags: OptionalPatch<[String]>
        ) -> String?,
        onDelete: @escaping (_ taskId: String) -> Void
    ) {
        self.task = task
        self.lists = lists
        self.availableTags = availableTags
        self.onRequestNotificationPermission = onRequestNotificationPermission
        self.onToggleCompleteImmediate = onToggleCompleteImmediate
        self.attachmentManager = attachmentManager
        self.isAuthenticated = isAuthenticated
        self.attachmentsEnabled = attachmentsEnabled
        self.onUploadAttachment = onUploadAttachment
        self.onDeleteAttachment = onDeleteAttachment
        self.onSave = onSave
        self.onDelete = onDelete
        _title = State(initialValue: task.value.title)
        _lastSyncedTitle = State(initialValue: task.value.title)
        _completed = State(initialValue: task.value.isCompleted)
        _important = State(initialValue: task.value.isImportant)
        _inMyDay = State(initialValue: task.value.isInMyDay())
        _selectedListId = State(initialValue: task.value.listId)
        _selectedDueDate = State(initialValue: task.value.dueDateKey)
        let initialReminders = task.value.effectiveReminders
        _reminderEnabled = State(initialValue: !initialReminders.isEmpty)
        let parsedReminder = initialReminders.first.flatMap { TodoDateUtils.parseLocalDateTime($0.asDateTime) }
            ?? Calendar.current.date(byAdding: .hour, value: 1, to: Date())
            ?? Date()
        _reminderDate = State(initialValue: parsedReminder)
        _reminderEntries = State(initialValue: initialReminders)
        _selectedRecurrence = State(initialValue: task.value.recurrence)
        _tags = State(initialValue: TodoTagHelper.readTaskTags(task.value.tags))
        let plainNote = TodoJson.extractPlainTextNote(task.value.body)
        _noteText = State(initialValue: plainNote)
        _lastSyncedNote = State(initialValue: plainNote)
        _checklistRows = State(initialValue: Self.buildDraftRows(from: task.value.checklistItems, preserving: []))
        _checklistBaseIds = State(initialValue: Set(task.value.checklistItems.compactMap { $0.id?.isEmpty == false ? $0.id : nil }))
    }

    var body: some View {
        NavigationStack {
            Form {
                if let saveErrorMessage {
                    Section {
                        HStack(spacing: 8) {
                            Text(saveErrorMessage)
                                .font(.caption)
                                .foregroundStyle(TodoColors.overdueRed)
                            Spacer()
                            Button("放弃修改") {
                                textSaveTask?.cancel()
                                didFlushOnClose = true
                                dismiss()
                            }
                            .font(.caption.weight(.medium))
                            .buttonStyle(.borderless)
                        }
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
                                completed = nextCompleted
                                if onToggleCompleteImmediate(task.id, nextCompleted) {
                                    if !nextCompleted { TodoFeedbackEngine.shared.playTaskUncompleted() }
                                    AccessibilityNotification.Announcement(
                                        nextCompleted ? "已完成「\(title)」" : "已恢复未完成"
                                    ).post()
                                } else {
                                    completed = !nextCompleted
                                    saveErrorMessage = "账号状态已变更，无法更新完成状态"
                                }
                            } else {
                                if commitImmediatePatch(completed: nextCompleted) {
                                    completed = nextCompleted
                                    if !nextCompleted {
                                        TodoFeedbackEngine.shared.playTaskUncompleted()
                                    }
                                }
                            }
                        }

                        TextField("待办标题", text: $title, axis: .vertical)
                            .font(.headline)
                            .padding(.vertical, 8)
                            .focused($focusedField, equals: .title)
                            .submitLabel(.done)
                            .onSubmit {
                                flushTitle(revertIfEmpty: true)
                            }
                            .onChange(of: title) { _, newValue in
                                guard !isSyncingFromTask else { return }
                                if newValue != lastSyncedTitle {
                                    titleDirty = true
                                    saveErrorMessage = nil
                                    scheduleTextAutoSave()
                                }
                            }

                        Button {
                            TodoFeedbackEngine.shared.playLightTap()
                            let nextImportant = !important
                            if commitImmediatePatch(important: nextImportant) {
                                important = nextImportant
                            }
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

                    let effectiveStatus: TodoStatus = completed
                        ? .completed
                        : (task.value.isCompleted ? .notStarted : task.value.status)
                    if effectiveStatus.secondaryStatusLabel != nil {
                        LabeledContent("状态") {
                            TaskStatusBadge(status: effectiveStatus)
                        }
                        .accessibilityIdentifier("task_detail_status_badge")
                    }

                    if let draft = writingDraftURL(in: noteText) {
                        Button("回到云栈继续写") {
                            flushAndDismiss(returningTo: draft)
                        }
                        .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("openWritingDraft")
                    }
                    Toggle(isOn: Binding(
                        get: { inMyDay },
                        set: { next in
                            if commitImmediatePatch(myDayDate: .set(next ? TodoDateUtils.todayKey() : nil)) {
                                inMyDay = next
                            }
                        }
                    )) {
                        Label("添加到我的一天", systemImage: "sun.max")
                    }
                    .tint(TodoColors.accent)
                }

                Section {
                    ForEach(checklistRows) { row in
                        let item = row.item
                        let rowIndex = checklistRows.firstIndex(where: { $0.id == row.id })
                        HStack(alignment: .top, spacing: 8) {
                            TaskCompletionCheckbox(
                                isCompleted: item.isChecked,
                                accentColor: TodoColors.accent,
                                size: 20,
                                hitTargetSize: 32,
                                celebrationStyle: .subtle,
                                accessibilityLabel: item.displayName
                            ) {
                                toggleChecklistRow(row)
                            }
                            .accessibilityIdentifier("checklist_toggle_\(row.id)")

                            TextField("子步骤", text: Binding(
                                get: { stepNameDrafts[row.id] ?? item.displayName },
                                set: { stepNameDrafts[row.id] = $0 }
                            ), axis: .vertical)
                            .focused($focusedField, equals: .step(row.id))
                            .multilineTextAlignment(.leading)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .strikethrough(item.isChecked && focusedField != .step(row.id), color: .secondary)
                            .foregroundStyle(item.isChecked ? .secondary : .primary)
                            .submitLabel(.done)
                            .onSubmit { focusedField = nil }
                            .accessibilityIdentifier("checklist_title_\(row.id)")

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
                        .listRowSeparator(row.id == checklistRows.last?.id ? .hidden : .automatic, edges: .bottom)
                        .accessibilityIdentifier("checklist_row_\(row.id)")
                        .accessibilityAction(named: "上移") {
                            moveChecklistRow(row, direction: -1)
                        }
                        .accessibilityAction(named: "下移") {
                            moveChecklistRow(row, direction: 1)
                        }
                        .contextMenu {
                            if checklistRows.count > 1 {
                                Button {
                                    moveChecklistRow(row, direction: -1)
                                } label: {
                                    Label("上移", systemImage: "arrow.up")
                                }
                                .disabled((rowIndex ?? 0) <= 0)

                                Button {
                                    moveChecklistRow(row, direction: 1)
                                } label: {
                                    Label("下移", systemImage: "arrow.down")
                                }
                                .disabled((rowIndex ?? checklistRows.count - 1) >= checklistRows.count - 1)
                            }
                            Button(role: .destructive) {
                                removeChecklistRow(row)
                            } label: {
                                Label("删除", systemImage: "trash")
                            }
                        }
                    }
                    .onMove { offsets, destination in
                        moveChecklistRows(fromOffsets: offsets, toOffset: destination)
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
                    .listRowSeparator(.hidden, edges: .top)
                } header: {
                    HStack(spacing: 8) {
                        Text("子步骤")
                        if checklistRows.count > 1 {
                            Text("长按拖动排序")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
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
                            let nextEntries: [TodoReminderEntry]
                            if enabled {
                                let encoded = TodoDateUtils.encodeLocalReminderDateTime(reminderDate)
                                nextEntries = [
                                    TodoReminderEntry(
                                        id: TodoReminderEntry.primaryId,
                                        dateTime: encoded.dateTime,
                                        timeZone: encoded.timeZone
                                    ),
                                ]
                            } else {
                                nextEntries = []
                            }
                            if commitImmediatePatch(reminders: .set(nextEntries)) {
                                withAnimation(.snappy) {
                                    reminderEntries = nextEntries
                                    reminderEnabled = enabled
                                }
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

                        ForEach(Array(reminderEntries.enumerated()), id: \.element.id) { idx, entry in
                            let entryDate = TodoDateUtils.parseLocalDateTime(entry.asDateTime) ?? reminderDate
                            HStack(spacing: 8) {
                                DatePicker(
                                    idx == 0 ? "提醒时间" : "提醒 \(idx + 1)",
                                    selection: Binding(
                                        get: { entryDate },
                                        set: { next in
                                            updateReminderEntry(id: entry.id, date: next)
                                        }
                                    ),
                                    displayedComponents: [.date, .hourAndMinute]
                                )
                                Button {
                                    removeReminderEntry(id: entry.id)
                                } label: {
                                    Image(systemName: "minus.circle.fill")
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.borderless)
                                .accessibilityLabel("删除提醒 \(idx + 1)")
                            }
                        }

                        if reminderEntries.count < TodoReminderEntry.maxPerTask {
                            Button {
                                addNextReminderEntry()
                            } label: {
                                Label(
                                    "添加提醒（\(reminderEntries.count)/\(TodoReminderEntry.maxPerTask)）",
                                    systemImage: "plus.circle"
                                )
                            }
                            .accessibilityIdentifier("ios_detail_add_reminder")
                        }
                    }

                    Picker(selection: Binding(
                        get: { selectedRecurrence?.preset ?? .none },
                        set: { next in
                            let currentPreset = selectedRecurrence?.preset ?? .none
                            if next == .none && selectedRecurrence?.isCustom == true && currentPreset == .none {
                                return
                            }
                            let nextDuePatch: OptionalPatch<String?>
                            let nextDueKey: String?
                            let nextRecurrence: TodoRecurrence?
                            if next == .none {
                                nextDuePatch = .unchanged
                                nextDueKey = selectedDueDate
                                nextRecurrence = nil
                            } else {
                                if selectedDueDate == nil {
                                    let today = TodoDateUtils.todayKey()
                                    nextDuePatch = .set(today)
                                    nextDueKey = today
                                } else {
                                    nextDuePatch = .unchanged
                                    nextDueKey = selectedDueDate
                                }
                                nextRecurrence = TodoRecurrenceEngine.buildRecurrence(
                                    preset: next,
                                    baseDateKey: nextDueKey
                                )
                            }
                            if commitImmediatePatch(
                                dueDateKey: nextDuePatch,
                                recurrence: .set(nextRecurrence)
                            ) {
                                selectedDueDate = nextDueKey
                                selectedRecurrence = nextRecurrence
                            }
                        }
                    )) {
                        ForEach(TodoRecurrencePreset.allCases) { preset in
                            Text(preset.label).tag(preset)
                        }
                    } label: {
                        Label("重复", systemImage: "repeat")
                    }

                    if let activeRecurrence = selectedRecurrence, activeRecurrence.isCustom {
                        HStack {
                            Text("当前规则：\(activeRecurrence.displayLabel)（保留规则）")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button("清除重复", role: .destructive) {
                                if commitImmediatePatch(recurrence: .set(nil)) {
                                    selectedRecurrence = nil
                                }
                            }
                            .buttonStyle(.borderless)
                            .font(.caption)
                        }
                    }

                    Button {
                        if showCustomRecurrenceEditor {
                            showCustomRecurrenceEditor = false
                        } else {
                            prepareCustomRecurrenceDraft()
                            showCustomRecurrenceEditor = true
                        }
                    } label: {
                        HStack {
                            Label(
                                showCustomRecurrenceEditor ? "收起自定义规则" : "自定义重复规则…",
                                systemImage: "slider.horizontal.3"
                            )
                            Spacer()
                            Image(systemName: showCustomRecurrenceEditor ? "chevron.up" : "chevron.down")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .foregroundStyle(.primary)

                    if showCustomRecurrenceEditor {
                        VStack(alignment: .leading, spacing: 10) {
                            Stepper("每 \(customRecurrenceInterval) \(customRecurrenceUnit.label)", value: $customRecurrenceInterval, in: 1...99)
                                .font(.subheadline)

                            Picker("单位", selection: $customRecurrenceUnit) {
                                ForEach(TodoCustomRecurrenceUnit.allCases) { unit in
                                    Text(unit.label).tag(unit)
                                }
                            }
                            .pickerStyle(.segmented)

                            if customRecurrenceUnit == .weekly {
                                let weekdays: [(key: String, label: String)] = [
                                    ("monday", "一"),
                                    ("tuesday", "二"),
                                    ("wednesday", "三"),
                                    ("thursday", "四"),
                                    ("friday", "五"),
                                    ("saturday", "六"),
                                    ("sunday", "日"),
                                ]
                                HStack(spacing: 6) {
                                    ForEach(weekdays, id: \.key) { day in
                                        let active = customRecurrenceDays.contains(day.key)
                                        Button {
                                            if active {
                                                if customRecurrenceDays.count > 1 {
                                                    customRecurrenceDays.remove(day.key)
                                                }
                                            } else {
                                                customRecurrenceDays.insert(day.key)
                                            }
                                        } label: {
                                            Text(day.label)
                                                .font(.caption.weight(.medium))
                                                .frame(maxWidth: .infinity)
                                                .padding(.vertical, 6)
                                                .background(
                                                    active ? TodoColors.accent : Color(.secondarySystemBackground),
                                                    in: RoundedRectangle(cornerRadius: 8)
                                                )
                                                .foregroundStyle(active ? .white : .primary)
                                        }
                                        .buttonStyle(.borderless)
                                    }
                                }
                            }

                            Picker("结束条件", selection: $customRecurrenceEndMode) {
                                ForEach(TodoCustomRecurrenceEndMode.allCases) { mode in
                                    Text(mode.label).tag(mode)
                                }
                            }
                            .pickerStyle(.segmented)

                            if customRecurrenceEndMode == .endDate {
                                DatePicker("结束日期", selection: $customRecurrenceEndDate, displayedComponents: .date)
                            } else if customRecurrenceEndMode == .numbered {
                                Stepper("共 \(customRecurrenceCount) 次", value: $customRecurrenceCount, in: 1...999)
                                    .font(.subheadline)
                            }

                            HStack {
                                Spacer()
                                Button("应用规则") {
                                    let effectiveDue = selectedDueDate ?? TodoDateUtils.todayKey()
                                    let nextDuePatch: OptionalPatch<String?> = selectedDueDate == nil ? .set(effectiveDue) : .unchanged
                                    let cal = TodoDateUtils.gregorianCalendar()
                                    let endKey = TodoDateUtils.dateKey(from: customRecurrenceEndDate, calendar: cal)
                                    let built = TodoRecurrenceEngine.buildCustomRecurrence(
                                        unit: customRecurrenceUnit,
                                        interval: customRecurrenceInterval,
                                        daysOfWeek: Array(customRecurrenceDays),
                                        endMode: customRecurrenceEndMode,
                                        endDateKey: endKey,
                                        numberOfOccurrences: customRecurrenceCount,
                                        baseDateKey: effectiveDue,
                                        existing: selectedRecurrence
                                    )
                                    if commitImmediatePatch(
                                        dueDateKey: nextDuePatch,
                                        recurrence: .set(built)
                                    ) {
                                        selectedDueDate = effectiveDue
                                        selectedRecurrence = built
                                        showCustomRecurrenceEditor = false
                                    }
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                            }
                        }
                        .padding(.vertical, 4)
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
                                    if commitImmediatePatch(dueDateKey: .set(nil)) {
                                        selectedDueDate = nil
                                    }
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
                    .foregroundStyle(.primary)

                    if showDatePicker {
                        DatePicker(
                            "截止日期",
                            selection: $pickerDate,
                            displayedComponents: .date
                        )
                        .datePickerStyle(.graphical)
                        .onChange(of: pickerDate) { _, newDate in
                            guard showDatePicker else { return }
                            let key = TodoDateUtils.dateKey(from: newDate)
                            guard key != selectedDueDate else { return }
                            if commitImmediatePatch(dueDateKey: .set(key)) {
                                selectedDueDate = key
                            }
                        }
                    }
                }

                Section("所属清单") {
                    Picker(selection: Binding(
                        get: { selectedListId },
                        set: { newVal in
                            if commitImmediatePatch(listId: .set(newVal)) {
                                selectedListId = newVal
                            }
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

                TaskTagsSection(
                    tags: tags,
                    availableTags: availableTags,
                    newTagText: $newTagText,
                    addTag: addTag,
                    removeTag: removeTag
                )

                Section("备注") {
                    TextEditor(text: $noteText)
                        .scrollContentBackground(.hidden)
                        .frame(minHeight: 110)
                        .focused($focusedField, equals: .note)
                        .overlay(alignment: .topLeading) {
                            if noteText.isEmpty {
                                Text("添加备注…")
                                    .foregroundStyle(.tertiary)
                                    .padding(.top, 8)
                                    .padding(.leading, 5)
                                    .allowsHitTesting(false)
                            }
                        }
                        .onChange(of: noteText) { _, newValue in
                            guard !isSyncingFromTask else { return }
                            if newValue != lastSyncedNote {
                                noteDirty = true
                                saveErrorMessage = nil
                                scheduleTextAutoSave()
                            }
                        }
                }

                if let attachmentManager {
                    Section("图片附件（\(task.value.attachments.count)/20）") {
                        TodoAttachmentStripView(
                            task: task,
                            isAuthenticated: isAuthenticated,
                            attachmentsEnabled: attachmentsEnabled,
                            attachmentManager: attachmentManager
                        ) { attachment in
                            _ = await onDeleteAttachment?(task.id, attachment.id)
                        }

                        if let attachmentLoadError {
                            Text(attachmentLoadError)
                                .font(.caption)
                                .foregroundStyle(TodoColors.overdueRed)
                        }

                        if isAuthenticated && attachmentsEnabled {
                            PhotosPicker(
                                selection: $selectedPhotoItem,
                                matching: .images,
                                photoLibrary: .shared()
                            ) {
                                Label("从相册添加图片", systemImage: "photo.badge.plus")
                            }
                            .disabled(attachmentManager.uploadingTaskIds.contains(task.id.lowercased()))
                        }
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
                                .foregroundStyle(.primary)
                            }
                        }
                    }
                }

                Section {
                    Button("删除待办", role: .destructive) {
                        confirmDelete = true
                    }
                    .frame(maxWidth: .infinity, alignment: .center)
                    .confirmationDialog("确定删除这条待办？", isPresented: $confirmDelete, titleVisibility: .visible) {
                        Button("删除", role: .destructive) {
                            didDelete = true
                            didFlushOnClose = true
                            textSaveTask?.cancel()
                            onDelete(task.id)
                            dismiss()
                        }
                        Button("取消", role: .cancel) {}
                    }
                } footer: {
                    let createdLabel = TodoTimestampFormatter.formatDetailTimestamp(task.createdAt)
                    let updatedLabel = TodoTimestampFormatter.formatDetailTimestamp(task.updatedAt)
                    VStack(alignment: .leading, spacing: 2) {
                        if let createdLabel {
                            Text("创建于 \(createdLabel)")
                                .accessibilityIdentifier("task_detail_created_at")
                        }
                        if let updatedLabel {
                            Text("更新于 \(updatedLabel)")
                                .accessibilityIdentifier("task_detail_updated_at")
                        }
                        Text("修改将自动保存")
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
                    .padding(.top, 4)
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("待办详情")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") {
                        flushAndDismiss()
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("task_detail_done_button")
                }
            }
            .onChange(of: focusedField) { previous, current in
                if previous == .title && current != .title {
                    flushTitle(revertIfEmpty: true)
                } else if previous == .note && current != .note {
                    flushNote()
                } else if case .step(let id) = previous {
                    flushStepName(id)
                }
            }
            .onChange(of: task) { _, latest in
                isSyncingFromTask = true
                defer { isSyncingFromTask = false }
                let serverTitle = latest.value.title
                let preserveFocusedTrailingSpace =
                    focusedField == .title &&
                    !titleDirty &&
                    title.trimmingCharacters(in: .whitespacesAndNewlines) == serverTitle.trimmingCharacters(in: .whitespacesAndNewlines) &&
                    title != serverTitle
                if !titleDirty && !preserveFocusedTrailingSpace {
                    title = serverTitle
                }
                lastSyncedTitle = serverTitle
                completed = latest.value.isCompleted
                important = latest.value.isImportant
                inMyDay = latest.value.isInMyDay()
                selectedListId = latest.value.listId
                selectedDueDate = latest.value.dueDateKey
                let latestReminders = latest.value.effectiveReminders
                reminderEntries = latestReminders
                reminderEnabled = !latestReminders.isEmpty
                if let first = latestReminders.first, let parsed = TodoDateUtils.parseLocalDateTime(first.asDateTime) {
                    reminderDate = parsed
                }
                selectedRecurrence = latest.value.recurrence
                tags = TodoTagHelper.readTaskTags(latest.value.tags)
                let serverNote = TodoJson.extractPlainTextNote(latest.value.body)
                let preserveFocusedNoteWhitespace =
                    focusedField == .note &&
                    !noteDirty &&
                    noteText.trimmingCharacters(in: .whitespacesAndNewlines) == serverNote.trimmingCharacters(in: .whitespacesAndNewlines) &&
                    noteText != serverNote
                if !noteDirty && !preserveFocusedNoteWhitespace {
                    noteText = serverNote
                }
                lastSyncedNote = serverNote
                // Merge pending local checklist edits on top of latest server/local checklist unless full array draft is active
                let latestIds = Set(latest.value.checklistItems.compactMap { $0.id?.isEmpty == false ? $0.id : nil })
                if !checklistFullArrayDirty {
                    let merged = TodoRepository.applyChecklistChanges(pendingChecklistChanges, to: latest.value.checklistItems)
                    checklistRows = Self.buildDraftRows(from: merged, preserving: checklistRows)
                } else {
                    // Preserve newly synced remote items even while a legacy full-array reorder is active.
                    let existingIds = Set(checklistRows.compactMap { $0.item.id?.isEmpty == false ? $0.item.id : nil })
                    let newlyAdded = latest.value.checklistItems.filter { item in
                        guard let id = item.id, !id.isEmpty else { return false }
                        return !checklistBaseIds.contains(id) && !existingIds.contains(id)
                    }
                    if !newlyAdded.isEmpty {
                        checklistRows.append(contentsOf: Self.buildDraftRows(from: newlyAdded, preserving: []))
                    }
                }
                checklistBaseIds.formUnion(latestIds)
            }
            .onDisappear {
                textSaveTask?.cancel()
                if !didDelete && !didFlushOnClose {
                    if flushPendingEdits() {
                        didFlushOnClose = true
                    }
                }
            }
            .onChange(of: selectedPhotoItem) { _, newItem in
                guard let newItem else { return }
                selectedPhotoItem = nil
                attachmentLoadError = nil
                let targetTaskId = task.id
                Task {
                    do {
                        guard let data = try await newItem.loadTransferable(type: Data.self) else {
                            attachmentLoadError = "无法读取所选图片。"
                            return
                        }
                        let filename = "photo.\(TodoAttachmentImageInspector.extensionForContentType(TodoAttachmentImageInspector.detectContentType(from: data) ?? "image/jpeg"))"
                        _ = await onUploadAttachment?(targetTaskId, data, filename)
                    } catch {
                        attachmentLoadError = "读取相册图片失败：\(error.localizedDescription)"
                    }
                }
            }
        }
        .completionFireworksHost()
        .presentationDragIndicator(.visible)
        .interactiveDismissDisabled(hasPendingUncommittedEdits)
        .onAppear {
            TodoFeedbackEngine.shared.prepare()
        }
    }

    @ViewBuilder
    private func dateQuickChip(label: String, key: String) -> some View {
        let selected = (selectedDueDate == key)
        Button {
            TodoFeedbackEngine.shared.playLightTap()
            let nextDue: String? = selected ? nil : key
            if commitImmediatePatch(dueDateKey: .set(nextDue)) {
                selectedDueDate = nextDue
            }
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
            let nextDate = dateProvider()
            let encoded = TodoDateUtils.encodeLocalReminderDateTime(nextDate)
            let newEntry = TodoReminderEntry(
                id: UUID().uuidString.lowercased(),
                dateTime: encoded.dateTime,
                timeZone: encoded.timeZone
            )
            var nextList = reminderEntries
            if nextList.count < TodoReminderEntry.maxPerTask {
                nextList.append(newEntry)
            } else {
                nextList[nextList.count - 1] = newEntry
            }
            let normalized = TodoReminderNormalizer.normalize(nextList)
            var rebuilt: [TodoReminderEntry] = []
            if let primary = normalized.primary {
                rebuilt.append(TodoReminderEntry(id: TodoReminderEntry.primaryId, dateTime: primary.dateTime, timeZone: primary.timeZone))
            }
            rebuilt.append(contentsOf: normalized.additional)
            if commitImmediatePatch(reminders: .set(rebuilt)) {
                reminderEntries = rebuilt
                reminderEnabled = !rebuilt.isEmpty
                reminderDate = nextDate
            }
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

    @discardableResult
    private func flushStepName(_ id: String) -> Bool {
        guard let draft = stepNameDrafts[id] else { return true }
        let name = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let index = checklistRows.firstIndex(where: { $0.id == id }),
              !name.isEmpty, name != checklistRows[index].item.displayName else {
            stepNameDrafts[id] = nil
            return true
        }

        let saved: Bool
        if let stepId = checklistRows[index].item.id, !stepId.isEmpty {
            saved = commitImmediatePatch(checklistChanges: [.renamed(id: stepId, displayName: name)])
        } else {
            var items = checklistRows.map(\.item)
            items[index].displayName = name
            saved = commitImmediatePatch(checklistItems: .set(items))
        }
        guard saved else { return false }
        checklistRows[index].item.displayName = name
        stepNameDrafts[id] = nil
        return true
    }

    private func toggleChecklistRow(_ row: ChecklistDraftRow) {
        guard let index = checklistRows.firstIndex(where: { $0.id == row.id }) else { return }
        let targetChecked = !checklistRows[index].item.isChecked
        var updatedRows = checklistRows
        updatedRows[index].item.isChecked = targetChecked
        let stepId = row.item.id?.trimmingCharacters(in: .whitespacesAndNewlines)
        let saved: Bool
        if let stepId, !stepId.isEmpty, !checklistFullArrayDirty {
            saved = commitImmediatePatch(
                checklistChanges: [.setChecked(id: stepId, isChecked: targetChecked)]
            )
        } else {
            saved = commitImmediatePatch(
                checklistItems: .set(updatedRows.map(\.item))
            )
        }
        guard saved else { return }
        withAnimation(.easeInOut(duration: 0.2)) {
            checklistRows = updatedRows
            pendingChecklistChanges.removeAll()
            checklistFullArrayDirty = false
        }
        if !targetChecked {
            TodoFeedbackEngine.shared.playSubtaskUncompleted()
        }
    }

    private func removeChecklistRow(_ row: ChecklistDraftRow) {
        guard let index = checklistRows.firstIndex(where: { $0.id == row.id }) else { return }
        var updatedRows = checklistRows
        let removed = updatedRows.remove(at: index).item
        let stepId = removed.id?.trimmingCharacters(in: .whitespacesAndNewlines)
        let saved: Bool
        if let stepId, !stepId.isEmpty, !checklistFullArrayDirty {
            saved = commitImmediatePatch(
                checklistChanges: [.removed(id: stepId)]
            )
        } else {
            saved = commitImmediatePatch(
                checklistItems: .set(updatedRows.map(\.item))
            )
        }
        guard saved else { return }
        checklistRows = updatedRows
        stepNameDrafts[row.id] = nil
        pendingChecklistChanges.removeAll()
        checklistFullArrayDirty = false
    }

    private func moveChecklistRows(fromOffsets: IndexSet, toOffset: Int) {
        guard checklistRows.count > 1, !fromOffsets.isEmpty else { return }
        TodoFeedbackEngine.shared.playLightTap()
        var updatedRows = checklistRows
        updatedRows.move(fromOffsets: fromOffsets, toOffset: toOffset)
        commitChecklistOrder(updatedRows)
    }

    private func moveChecklistRow(_ row: ChecklistDraftRow, direction: Int) {
        guard let index = checklistRows.firstIndex(where: { $0.id == row.id }) else { return }
        let target = index + direction
        guard checklistRows.indices.contains(target) else { return }
        TodoFeedbackEngine.shared.playLightTap()
        let destination = direction > 0 ? target + 1 : target
        var updatedRows = checklistRows
        updatedRows.move(fromOffsets: IndexSet(integer: index), toOffset: destination)
        commitChecklistOrder(updatedRows)
    }

    private func commitChecklistOrder(_ updatedRows: [ChecklistDraftRow]) {
        var seen = Set<String>()
        var ids: [String] = []
        var allUnique = true
        for row in updatedRows {
            guard let rawId = row.item.id, !rawId.isEmpty, seen.insert(rawId).inserted else {
                allUnique = false
                break
            }
            ids.append(rawId)
        }
        let saved: Bool
        if allUnique && !checklistFullArrayDirty {
            saved = commitImmediatePatch(
                checklistChanges: [.reordered(orderedIds: ids)]
            )
        } else {
            saved = commitImmediatePatch(
                checklistItems: .set(updatedRows.map(\.item))
            )
        }
        guard saved else { return }
        checklistRows = updatedRows
        pendingChecklistChanges.removeAll()
        checklistFullArrayDirty = false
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
        if commitImmediatePatch(checklistChanges: [.added(step)]) {
            checklistRows.append(ChecklistDraftRow(id: stepId, item: step))
            pendingChecklistChanges.removeAll()
            checklistFullArrayDirty = false
            newStepText = ""
        }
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

    private func addNextReminderEntry() {
        guard reminderEntries.count < TodoReminderEntry.maxPerTask else { return }
        let lastDate = reminderEntries.last.flatMap { TodoDateUtils.parseLocalDateTime($0.asDateTime) }
        let baseDate = (lastDate.map { $0 > Date() ? $0 : Date() } ?? Date()).addingTimeInterval(3600)
        let encoded = TodoDateUtils.encodeLocalReminderDateTime(baseDate)
        let nextList = reminderEntries + [
            TodoReminderEntry(
                id: UUID().uuidString.lowercased(),
                dateTime: encoded.dateTime,
                timeZone: encoded.timeZone
            ),
        ]
        applyNormalizedReminders(nextList)
    }

    private func updateReminderEntry(id: String, date: Date) {
        let encoded = TodoDateUtils.encodeLocalReminderDateTime(date)
        let nextList = reminderEntries.map { entry in
            entry.id == id
                ? TodoReminderEntry(id: entry.id, dateTime: encoded.dateTime, timeZone: encoded.timeZone)
                : entry
        }
        applyNormalizedReminders(nextList)
    }

    private func removeReminderEntry(id: String) {
        let nextList = reminderEntries.filter { $0.id != id }
        applyNormalizedReminders(nextList)
    }

    private func applyNormalizedReminders(_ rawList: [TodoReminderEntry]) {
        let normalized = TodoReminderNormalizer.normalize(rawList)
        var rebuilt: [TodoReminderEntry] = []
        if let primary = normalized.primary {
            rebuilt.append(TodoReminderEntry(id: TodoReminderEntry.primaryId, dateTime: primary.dateTime, timeZone: primary.timeZone))
        }
        rebuilt.append(contentsOf: normalized.additional)
        if commitImmediatePatch(reminders: .set(rebuilt)) {
            withAnimation(.snappy) {
                reminderEntries = rebuilt
                reminderEnabled = !rebuilt.isEmpty
                if let first = rebuilt.first, let parsed = TodoDateUtils.parseLocalDateTime(first.asDateTime) {
                    reminderDate = parsed
                }
            }
        }
    }

    @discardableResult
    private func commitImmediatePatch(
        title: String? = nil,
        completed: Bool? = nil,
        important: Bool? = nil,
        listId: OptionalPatch<String?> = .unchanged,
        dueDateKey: OptionalPatch<String?> = .unchanged,
        noteText: OptionalPatch<String?> = .unchanged,
        reminderDateTime: OptionalPatch<TodoDateTime?> = .unchanged,
        isReminderOn: OptionalPatch<Bool> = .unchanged,
        reminders: OptionalPatch<[TodoReminderEntry]> = .unchanged,
        recurrence: OptionalPatch<TodoRecurrence?> = .unchanged,
        myDayDate: OptionalPatch<String?> = .unchanged,
        checklistItems: OptionalPatch<[TodoChecklistItem]> = .unchanged,
        checklistChanges: [TodoChecklistChange] = [],
        tags: OptionalPatch<[String]> = .unchanged
    ) -> Bool {
        guard !didDelete else { return false }
        if let error = onSave(
            task.id,
            title,
            completed,
            important,
            listId,
            dueDateKey,
            noteText,
            reminderDateTime,
            isReminderOn,
            reminders,
            recurrence,
            myDayDate,
            checklistItems,
            checklistChanges,
            tags
        ) {
            saveErrorMessage = error
            return false
        }
        saveErrorMessage = nil
        return true
    }

    private func scheduleTextAutoSave() {
        textSaveTask?.cancel()
        textSaveTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 500_000_000)
            guard !Task.isCancelled else { return }
            flushTitle(revertIfEmpty: false)
            flushNote()
        }
    }

    private func flushTitle(revertIfEmpty: Bool) -> Bool {
        guard !didDelete, titleDirty else { return true }
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let serverTitle = lastSyncedTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            if revertIfEmpty {
                isSyncingFromTask = true
                title = lastSyncedTitle
                isSyncingFromTask = false
                titleDirty = false
            }
            return true
        }
        if trimmed == serverTitle {
            if revertIfEmpty && title != trimmed {
                isSyncingFromTask = true
                title = trimmed
                isSyncingFromTask = false
            }
            titleDirty = false
            return true
        }
        if commitImmediatePatch(title: trimmed) {
            lastSyncedTitle = trimmed
            if revertIfEmpty && title != trimmed {
                isSyncingFromTask = true
                title = trimmed
                isSyncingFromTask = false
            }
            titleDirty = title.trimmingCharacters(in: .whitespacesAndNewlines) != trimmed
            return true
        }
        return false
    }

    private func flushNote() -> Bool {
        guard !didDelete, noteDirty else { return true }
        if noteText == lastSyncedNote {
            noteDirty = false
            return true
        }
        let submitted = noteText
        if commitImmediatePatch(noteText: .set(submitted)) {
            lastSyncedNote = submitted
            noteDirty = noteText != submitted
            return true
        }
        return false
    }

    private var hasPendingUncommittedEdits: Bool {
        saveErrorMessage != nil
            || titleDirty
            || noteDirty
            || !newTagText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !stepNameDrafts.isEmpty
            || !pendingChecklistChanges.isEmpty
            || checklistFullArrayDirty
    }

    private func flushPendingEdits() -> Bool {
        guard !didDelete else { return true }
        textSaveTask?.cancel()
        guard flushTitle(revertIfEmpty: true) else { return false }
        guard flushNote() else { return false }
        for id in stepNameDrafts.keys {
            guard flushStepName(id) else { return false }
        }
        let pendingTagRaw = newTagText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !pendingTagRaw.isEmpty {
            let mergeResult = TodoTagHelper.mergeNewTag(existing: tags, rawInput: pendingTagRaw)
            if let err = mergeResult.error {
                saveErrorMessage = err
                return false
            }
            if mergeResult.next != tags {
                guard commitImmediatePatch(tags: .set(mergeResult.next)) else { return false }
                tags = mergeResult.next
                newTagText = ""
            }
        }
        return true
    }

    private func flushAndDismiss(returningTo draft: URL? = nil) {
        if !didFlushOnClose {
            guard flushPendingEdits() else { return }
            didFlushOnClose = true
        }
        dismiss()
        if let draft { openURL(draft) }
    }

    private func addTag(_ raw: String, fromSuggestion: Bool = false) {
        let merged = TodoTagHelper.mergeNewTag(existing: tags, rawInput: raw)
        if let error = merged.error {
            saveErrorMessage = error
            return
        }
        saveErrorMessage = nil
        if !fromSuggestion {
            newTagText = ""
        }
        guard merged.next != tags else { return }
        if commitImmediatePatch(tags: .set(merged.next)) {
            tags = merged.next
        }
    }

    private func removeTag(_ tag: String) {
        let key = TodoTagHelper.tagKey(tag)
        let next = tags.filter { TodoTagHelper.tagKey($0) != key }
        guard next != tags else { return }
        if commitImmediatePatch(tags: .set(next)) {
            tags = next
            saveErrorMessage = nil
        }
    }

    private func prepareCustomRecurrenceDraft() {
        let patternType = selectedRecurrence?.pattern.type.lowercased() ?? ""
        switch patternType {
        case "daily":
            customRecurrenceUnit = .daily
        case "absolutemonthly", "relativemonthly":
            customRecurrenceUnit = .monthly
        case "absoluteyearly", "relativeyearly":
            customRecurrenceUnit = .yearly
        default:
            customRecurrenceUnit = .weekly
        }
        customRecurrenceInterval = min(99, max(1, selectedRecurrence?.pattern.interval ?? 1))
        let existingDays = Set((selectedRecurrence?.pattern.daysOfWeek ?? []).map { $0.lowercased() })
        if !existingDays.isEmpty {
            customRecurrenceDays = existingDays
        } else {
            let cal = TodoDateUtils.gregorianCalendar()
            let anchorDate = selectedDueDate.flatMap { TodoDateUtils.date(fromKey: $0, calendar: cal) } ?? Date()
            let weekday = cal.component(.weekday, from: anchorDate)
            let names = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]
            customRecurrenceDays = [names[max(0, min(6, weekday - 1))]]
        }
        let rangeType = selectedRecurrence?.range?.type.lowercased() ?? ""
        let cal = TodoDateUtils.gregorianCalendar()
        if rangeType == "enddate",
           let endStr = selectedRecurrence?.range?.endDate,
           let parsedEnd = TodoDateUtils.date(fromKey: endStr, calendar: cal)
        {
            customRecurrenceEndMode = .endDate
            customRecurrenceEndDate = parsedEnd
        } else if rangeType == "numbered", let count = selectedRecurrence?.range?.numberOfOccurrences {
            customRecurrenceEndMode = .numbered
            customRecurrenceCount = min(999, max(1, count))
        } else {
            customRecurrenceEndMode = .noEnd
            customRecurrenceEndDate = cal.date(byAdding: .day, value: 30, to: Date()) ?? Date()
            customRecurrenceCount = 5
        }
    }
}
