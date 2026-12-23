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
        _ recurrence: OptionalPatch<TodoRecurrence?>,
        _ myDayDate: OptionalPatch<String?>,
        _ checklistItems: OptionalPatch<[TodoChecklistItem]>,
        _ checklistChanges: [TodoChecklistChange],
        _ tags: OptionalPatch<[String]>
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
    @State private var selectedRecurrence: TodoRecurrence?
    @State private var tags: [String]
    @State private var newTagText: String = ""
    @State private var noteText: String
    @State private var checklistRows: [ChecklistDraftRow]
    @State private var checklistBaseIds: Set<String>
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
    @State private var tagsDirty = false
    @State private var noteDirty = false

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
    @State private var confirmDiscardChanges = false
    @State private var saveErrorMessage: String?
    @State private var notificationDeniedHint: String?
    @State private var checklistCelebrationTriggers: [String: Int] = [:]
    @State private var selectedPhotoItem: PhotosPickerItem?
    @State private var attachmentLoadError: String?

    private var hasUnsavedChanges: Bool {
        titleDirty || completedDirty || importantDirty || myDayDirty || listDirty ||
            dueDateDirty || reminderDirty || recurrenceDirty || tagsDirty ||
            !newTagText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
            noteDirty || checklistFullArrayDirty || !pendingChecklistChanges.isEmpty
    }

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
        _selectedRecurrence = State(initialValue: task.value.recurrence)
        _tags = State(initialValue: TodoTagHelper.readTaskTags(task.value.tags))
        _noteText = State(initialValue: TodoJson.extractPlainTextNote(task.value.body))
        _checklistRows = State(initialValue: Self.buildDraftRows(from: task.value.checklistItems, preserving: []))
        _checklistBaseIds = State(initialValue: Set(task.value.checklistItems.compactMap { $0.id?.isEmpty == false ? $0.id : nil }))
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

                    if let draft = writingDraftURL(in: noteText) {
                        Button(hasUnsavedChanges ? "保存并回到云栈继续写" : "回到云栈继续写") {
                            commitAndDismiss(returningTo: draft)
                        }
                        .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("openWritingDraft")
                    }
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
                        let rowIndex = checklistRows.firstIndex(where: { $0.id == row.id })
                        HStack(spacing: 8) {
                            if checklistRows.count > 1 {
                                Image(systemName: "line.3.horizontal")
                                    .font(.caption)
                                    .foregroundStyle(.tertiary)
                                    .accessibilityHidden(true)
                            }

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
                        get: { selectedRecurrence?.preset ?? .none },
                        set: { next in
                            let currentPreset = selectedRecurrence?.preset ?? .none
                            if next == .none && selectedRecurrence?.isCustom == true && currentPreset == .none {
                                return
                            }
                            if next == .none {
                                selectedRecurrence = nil
                            } else {
                                if selectedDueDate == nil {
                                    selectedDueDate = TodoDateUtils.todayKey()
                                    dueDateDirty = true
                                }
                                selectedRecurrence = TodoRecurrenceEngine.buildRecurrence(
                                    preset: next,
                                    baseDateKey: selectedDueDate
                                )
                            }
                            recurrenceDirty = true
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
                                selectedRecurrence = nil
                                recurrenceDirty = true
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
                                    if selectedDueDate == nil {
                                        selectedDueDate = effectiveDue
                                        dueDateDirty = true
                                    }
                                    let cal = TodoDateUtils.gregorianCalendar()
                                    let endKey = TodoDateUtils.dateKey(from: customRecurrenceEndDate, calendar: cal)
                                    selectedRecurrence = TodoRecurrenceEngine.buildCustomRecurrence(
                                        unit: customRecurrenceUnit,
                                        interval: customRecurrenceInterval,
                                        daysOfWeek: Array(customRecurrenceDays),
                                        endMode: customRecurrenceEndMode,
                                        endDateKey: endKey,
                                        numberOfOccurrences: customRecurrenceCount,
                                        baseDateKey: effectiveDue,
                                        existing: selectedRecurrence
                                    )
                                    recurrenceDirty = true
                                    showCustomRecurrenceEditor = false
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
                    .foregroundStyle(.primary)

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
                            onDelete(task.id)
                            dismiss()
                        }
                        Button("取消", role: .cancel) {}
                    }
                } footer: {
                    let createdLabel = TodoTimestampFormatter.formatDetailTimestamp(task.createdAt)
                    let updatedLabel = TodoTimestampFormatter.formatDetailTimestamp(task.updatedAt)
                    if createdLabel != nil || updatedLabel != nil {
                        VStack(alignment: .leading, spacing: 2) {
                            if let createdLabel {
                                Text("创建于 \(createdLabel)")
                                    .accessibilityIdentifier("task_detail_created_at")
                            }
                            if let updatedLabel {
                                Text("更新于 \(updatedLabel)")
                                    .accessibilityIdentifier("task_detail_updated_at")
                            }
                        }
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                        .padding(.top, 4)
                    }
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
                    .confirmationDialog("放弃未保存的修改？", isPresented: $confirmDiscardChanges, titleVisibility: .visible) {
                        Button("放弃修改", role: .destructive) {
                            dismiss()
                        }
                        Button("继续编辑", role: .cancel) {}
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
                    selectedRecurrence = latest.value.recurrence
                }
                if !tagsDirty {
                    tags = TodoTagHelper.readTaskTags(latest.value.tags)
                }
                if !noteDirty { noteText = TodoJson.extractPlainTextNote(latest.value.body) }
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

    private func moveChecklistRows(fromOffsets: IndexSet, toOffset: Int) {
        guard checklistRows.count > 1, !fromOffsets.isEmpty else { return }
        TodoFeedbackEngine.shared.playLightTap()
        checklistRows.move(fromOffsets: fromOffsets, toOffset: toOffset)
        recordChecklistReorderChange()
    }

    private func moveChecklistRow(_ row: ChecklistDraftRow, direction: Int) {
        guard let index = checklistRows.firstIndex(where: { $0.id == row.id }) else { return }
        let target = index + direction
        guard checklistRows.indices.contains(target) else { return }
        TodoFeedbackEngine.shared.playLightTap()
        let destination = direction > 0 ? target + 1 : target
        checklistRows.move(fromOffsets: IndexSet(integer: index), toOffset: destination)
        recordChecklistReorderChange()
    }

    private func recordChecklistReorderChange() {
        var seen = Set<String>()
        var ids: [String] = []
        for row in checklistRows {
            guard let rawId = row.item.id, !rawId.isEmpty, seen.insert(rawId).inserted else {
                checklistFullArrayDirty = true
                pendingChecklistChanges.removeAll()
                return
            }
            ids.append(rawId)
        }
        if !checklistFullArrayDirty {
            pendingChecklistChanges.append(.reordered(orderedIds: ids))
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

    private func commitAndDismiss(returningTo draft: URL? = nil) {
        func finish() {
            dismiss()
            if let draft { openURL(draft) }
        }
        guard hasUnsavedChanges else {
            finish()
            return
        }

        let reminderPatch: OptionalPatch<TodoDateTime?> = if reminderDirty {
            reminderEnabled ? .set(TodoDateUtils.encodeLocalReminderDateTime(reminderDate)) : .set(nil)
        } else {
            .unchanged
        }
        let isReminderOnPatch: OptionalPatch<Bool> = reminderDirty ? .set(reminderEnabled) : .unchanged
        let recurrencePatch: OptionalPatch<TodoRecurrence?> = if recurrenceDirty {
            .set(selectedRecurrence)
        } else {
            .unchanged
        }
        let myDayPatch: OptionalPatch<String?> = if myDayDirty {
            .set(inMyDay ? TodoDateUtils.todayKey() : nil)
        } else {
            .unchanged
        }

        let pendingTagRaw = newTagText.trimmingCharacters(in: .whitespacesAndNewlines)
        var effectiveTags = tags
        var effectiveTagsDirty = tagsDirty
        if !pendingTagRaw.isEmpty {
            let mergeResult = TodoTagHelper.mergeNewTag(existing: tags, rawInput: pendingTagRaw)
            if let error = mergeResult.error {
                saveErrorMessage = error
                return
            }
            effectiveTags = mergeResult.next
            if effectiveTags != tags {
                effectiveTagsDirty = true
            }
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
            deltaChanges,
            effectiveTagsDirty ? .set(effectiveTags) : .unchanged
        ) {
            if !pendingTagRaw.isEmpty {
                tags = effectiveTags
                newTagText = ""
                tagsDirty = effectiveTagsDirty
            }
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
        finish()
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
        tags = merged.next
        tagsDirty = true
    }

    private func removeTag(_ tag: String) {
        let key = TodoTagHelper.tagKey(tag)
        let next = tags.filter { TodoTagHelper.tagKey($0) != key }
        guard next != tags else { return }
        tags = next
        tagsDirty = true
        saveErrorMessage = nil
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
