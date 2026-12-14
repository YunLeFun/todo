import AppKit
import SwiftUI
import UniformTypeIdentifiers

struct MacTodoInspectorView: View {
    let task: TodoTaskItem
    @Bindable var container: TodoAppContainer
    let onDeleted: (TodoTaskItem) -> Void

    @Environment(\.openURL) private var openURL

    @State private var titleDraft: String = ""
    @State private var titleDirty: Bool = false
    @State private var noteDraft: String = ""
    @State private var noteDirty: Bool = false
    @State private var newStepTitle: String = ""
    @State private var newCategoryText: String = ""
    @State private var categoryErrorMessage: String? = nil
    @State private var showCustomDuePicker: Bool = false
    @State private var showCustomRecurrenceEditor: Bool = false
    @State private var customRecurrenceUnit: TodoCustomRecurrenceUnit = .weekly
    @State private var customRecurrenceInterval: Int = 1
    @State private var customRecurrenceDays: Set<String> = ["monday"]
    @State private var customRecurrenceEndMode: TodoCustomRecurrenceEndMode = .noEnd
    @State private var customRecurrenceEndDate: Date = Date()
    @State private var customRecurrenceCount: Int = 5
    @State private var customDueDate: Date = Date()
    @State private var reminderDateDraft: Date = Date()
    @State private var notificationDeniedHint: String?
    @State private var isConfirmingDelete: Bool = false
    @State private var isAttachmentImporterPresented: Bool = false
    @State private var localAttachmentError: String?

    private var repo: TodoRepository { container.repository }

    var body: some View {
        let lists = repo.snapshot.lists
        let today = Date()
        let inMyDay = task.value.isInMyDay(today: today)
        let currentDueDisplay = TodoDateUtils.formatDueDisplay(task.value.dueDateKey, today: today)
        let currentRecurrence = task.value.recurrence?.preset ?? .none

        Form {
            Section {
                HStack(alignment: .center, spacing: 10) {
                    TaskCompletionCheckbox(
                        isCompleted: task.value.isCompleted,
                        accentColor: TodoColors.accent,
                        size: 20,
                        hitTargetSize: 28,
                        isImportant: task.value.isImportant,
                        celebrationStyle: .subtle,
                        celebrationTrigger: 0,
                        triggersCelebrationOnTap: true,
                        accessibilityLabel: task.value.isCompleted ? "取消完成" : "标记完成"
                    ) {
                        if !task.value.isCompleted {
                            TodoFeedbackEngine.shared.playTaskCompleted()
                        } else {
                            TodoFeedbackEngine.shared.playTaskUncompleted()
                        }
                        _ = repo.toggleTaskCompleted(taskId: task.id)
                    }

                    TextField("待办标题", text: $titleDraft, axis: .vertical)
                        .font(.headline)
                        .onChange(of: titleDraft) { _, newValue in
                            titleDirty = newValue != task.value.title
                        }
                        .onSubmit {
                            commitTitle()
                        }

                    Button {
                        TodoFeedbackEngine.shared.playLightTap()
                        _ = repo.toggleTaskImportant(taskId: task.id)
                    } label: {
                        Image(systemName: task.value.isImportant ? "star.fill" : "star")
                            .foregroundStyle(task.value.isImportant ? TodoColors.importantAmber : .secondary)
                    }
                    .buttonStyle(.borderless)
                    .help(task.value.isImportant ? "取消重要" : "标为重要")
                }

                if titleDraft.trimmingCharacters(in: .whitespacesAndNewlines) != task.value.title {
                    HStack {
                        Spacer()
                        Button("保存标题") {
                            commitTitle()
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                    }
                }
            }

            Section("计划与提醒") {
                Toggle("添加到「我的一天」", isOn: Binding(
                    get: { inMyDay },
                    set: { _ in
                        _ = repo.toggleTaskMyDay(taskId: task.id, today: today)
                    }
                ))

                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text("截止日期")
                        Spacer()
                        if let currentDueDisplay {
                            Text(currentDueDisplay.label)
                                .font(.caption)
                                .foregroundStyle(currentDueDisplay.tone == .overdue ? TodoColors.overdueRed : .secondary)
                        } else {
                            Text("未设置")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }

                    HStack(spacing: 6) {
                        Button("今天") {
                            _ = repo.updateTask(taskId: task.id, dueDateKey: .set(TodoDateUtils.todayKey(today: today)))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)

                        Button("明天") {
                            _ = repo.updateTask(taskId: task.id, dueDateKey: .set(TodoDateUtils.tomorrowKey(today: today)))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)

                        Button("自选") {
                            customDueDate = task.value.dueDateKey.flatMap { TodoDateUtils.date(fromKey: $0) } ?? today
                            showCustomDuePicker.toggle()
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)

                        if task.value.dueDateKey != nil {
                            Button("清除") {
                                showCustomDuePicker = false
                                _ = repo.updateTask(taskId: task.id, dueDateKey: .set(nil))
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }

                    if showCustomDuePicker {
                        DatePicker("选择日期", selection: $customDueDate, displayedComponents: .date)
                            .datePickerStyle(.compact)
                            .onChange(of: customDueDate) { _, newDate in
                                _ = repo.updateTask(taskId: task.id, dueDateKey: .set(TodoDateUtils.dateKey(from: newDate)))
                            }
                    }
                }

                Toggle("到点提醒", isOn: Binding(
                    get: { task.value.isReminderOn && task.value.reminderDateTime != nil },
                    set: { enable in
                        if enable {
                            enableReminder()
                        } else {
                            notificationDeniedHint = nil
                            _ = repo.updateTask(
                                taskId: task.id,
                                reminderDateTime: .set(nil),
                                isReminderOn: .set(false)
                            )
                        }
                    }
                ))

                if task.value.isReminderOn && task.value.reminderDateTime != nil {
                    DatePicker("提醒时间", selection: $reminderDateDraft, displayedComponents: [.date, .hourAndMinute])
                        .onChange(of: reminderDateDraft) { _, newDate in
                            let encoded = TodoDateUtils.encodeLocalReminderDateTime(newDate)
                            _ = repo.updateTask(
                                taskId: task.id,
                                reminderDateTime: .set(encoded),
                                isReminderOn: .set(true)
                            )
                        }
                }

                if let notificationDeniedHint {
                    Text(notificationDeniedHint)
                        .font(.caption)
                        .foregroundStyle(TodoColors.importantAmber)
                }

                Picker("重复规则", selection: Binding(
                    get: { currentRecurrence },
                    set: { nextPreset in
                        if nextPreset == .none && task.value.recurrence?.isCustom == true {
                            return
                        }
                        if nextPreset == .none {
                            _ = repo.updateTask(taskId: task.id, recurrence: .set(nil))
                            return
                        }
                        let effectiveDueKey = task.value.dueDateKey ?? TodoDateUtils.todayKey(today: today)
                        let nextRecurrence = TodoRecurrenceEngine.buildRecurrence(
                            preset: nextPreset,
                            baseDateKey: effectiveDueKey,
                            today: today
                        )
                        _ = repo.updateTask(
                            taskId: task.id,
                            dueDateKey: task.value.dueDateKey == nil ? .set(effectiveDueKey) : .unchanged,
                            recurrence: .set(nextRecurrence)
                        )
                    }
                )) {
                    ForEach(TodoRecurrencePreset.allCases) { preset in
                        Text(preset.label).tag(preset)
                    }
                }

                if let activeRecurrence = task.value.recurrence, activeRecurrence.isCustom {
                    HStack {
                        Text("当前规则：\(activeRecurrence.displayLabel)（保留规则）")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button("清除", role: .destructive) {
                            _ = repo.updateTask(taskId: task.id, recurrence: .set(nil))
                        }
                        .buttonStyle(.borderless)
                        .font(.caption)
                    }
                }

                DisclosureGroup("自定义重复规则", isExpanded: $showCustomRecurrenceEditor) {
                    VStack(alignment: .leading, spacing: 10) {
                        Stepper("每 \(customRecurrenceInterval) \(customRecurrenceUnit.label)", value: $customRecurrenceInterval, in: 1...99)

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
                                            .frame(width: 28, height: 24)
                                            .background(
                                                active ? TodoColors.accent : Color.secondary.opacity(0.14),
                                                in: RoundedRectangle(cornerRadius: 6)
                                            )
                                            .foregroundStyle(active ? .white : .primary)
                                    }
                                    .buttonStyle(.plain)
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
                        }

                        HStack {
                            Spacer()
                            Button("应用规则") {
                                let effectiveDueKey = task.value.dueDateKey ?? TodoDateUtils.todayKey(today: today)
                                let cal = TodoDateUtils.gregorianCalendar()
                                let endKey = TodoDateUtils.dateKey(from: customRecurrenceEndDate, calendar: cal)
                                let built = TodoRecurrenceEngine.buildCustomRecurrence(
                                    unit: customRecurrenceUnit,
                                    interval: customRecurrenceInterval,
                                    daysOfWeek: Array(customRecurrenceDays),
                                    endMode: customRecurrenceEndMode,
                                    endDateKey: endKey,
                                    numberOfOccurrences: customRecurrenceCount,
                                    baseDateKey: effectiveDueKey,
                                    existing: task.value.recurrence,
                                    today: today
                                )
                                _ = repo.updateTask(
                                    taskId: task.id,
                                    dueDateKey: task.value.dueDateKey == nil ? .set(effectiveDueKey) : .unchanged,
                                    recurrence: .set(built)
                                )
                                showCustomRecurrenceEditor = false
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                        }
                    }
                    .padding(.top, 6)
                }

                Picker("所属清单", selection: Binding(
                    get: { task.value.listId ?? "" },
                    set: { nextId in
                        let target: String? = nextId.isEmpty ? nil : nextId
                        _ = repo.updateTask(taskId: task.id, listId: .set(target))
                    }
                )) {
                    Text("收集箱").tag("")
                    ForEach(lists) { list in
                        Text(list.value.title).tag(list.id)
                    }
                }
            }

            let taskCategories = TodoCategoryHelper.readTaskCategories(task.value.categories)
            let existingCategoryKeys = Set(taskCategories.map { TodoCategoryHelper.tagKey($0) })
            let categorySuggestions: [String] = {
                var seen = existingCategoryKeys
                var list: [String] = []
                for tag in TodoCategoryHelper.availableCategories(from: repo.snapshot.tasks) + TodoCategoryHelper.presets {
                    let cleaned = TodoCategoryHelper.normalizeSingle(tag, maxCodePoints: TodoCategoryHelper.maxLength)
                    guard !cleaned.isEmpty else { continue }
                    let key = TodoCategoryHelper.canonicalKey(cleaned)
                    guard !seen.contains(key) else { continue }
                    seen.insert(key)
                    list.append(cleaned)
                    if list.count >= 10 { break }
                }
                return list
            }()

            Section("标签（\(taskCategories.count)/\(TodoCategoryHelper.maxCount)）") {
                if !taskCategories.isEmpty {
                    FlowLayout(spacing: 6, lineSpacing: 6) {
                        ForEach(taskCategories, id: \.self) { tag in
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(TodoColors.categoryAccentColor(for: tag))
                                    .frame(width: 7, height: 7)
                                Text("#\(tag)")
                                    .font(.caption.weight(.medium))
                                Button {
                                    let key = TodoCategoryHelper.tagKey(tag)
                                    let next = taskCategories.filter { TodoCategoryHelper.tagKey($0) != key }
                                    _ = repo.updateTask(taskId: task.id, categories: .set(next))
                                    categoryErrorMessage = nil
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.caption2)
                                }
                                .buttonStyle(.plain)
                            }
                            .foregroundStyle(.primary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(Color.secondary.opacity(0.14), in: Capsule())
                        }
                    }
                }

                HStack(spacing: 8) {
                    TextField(
                        taskCategories.count >= TodoCategoryHelper.maxCount
                            ? "已达 \(TodoCategoryHelper.maxCount) 个标签上限"
                            : "添加标签（如 工作 / 红色类别）",
                        text: $newCategoryText
                    )
                    .disabled(taskCategories.count >= TodoCategoryHelper.maxCount)
                    .onSubmit {
                        addInspectorCategory(current: taskCategories)
                    }

                    let canAdd = !newCategoryText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        && taskCategories.count < TodoCategoryHelper.maxCount
                    if canAdd {
                        Button("添加") {
                            addInspectorCategory(current: taskCategories)
                        }
                        .controlSize(.small)
                    }
                }

                if let categoryErrorMessage {
                    Text(categoryErrorMessage)
                        .font(.caption2)
                        .foregroundStyle(TodoColors.overdueRed)
                }

                if !categorySuggestions.isEmpty && taskCategories.count < TodoCategoryHelper.maxCount {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(categorySuggestions, id: \.self) { tag in
                                Button {
                                    let merged = TodoCategoryHelper.mergeNewCategory(existing: taskCategories, rawInput: tag)
                                    if let err = merged.error {
                                        categoryErrorMessage = err
                                    } else {
                                        categoryErrorMessage = nil
                                        _ = repo.updateTask(taskId: task.id, categories: .set(merged.next))
                                    }
                                } label: {
                                    HStack(spacing: 4) {
                                        Circle()
                                            .fill(TodoColors.categoryAccentColor(for: tag))
                                            .frame(width: 6, height: 6)
                                        Text("+ \(tag)")
                                            .font(.caption)
                                    }
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                        }
                    }
                }
            }

            Section("子步骤（\(task.value.checklistDone)/\(task.value.checklistTotal)）") {
                ForEach(Array(task.value.checklistItems.enumerated()), id: \.element.localIdentity) { index, item in
                    HStack(spacing: 8) {
                        Button {
                            if !item.isChecked {
                                TodoFeedbackEngine.shared.playSubtaskCompleted()
                            } else {
                                TodoFeedbackEngine.shared.playSubtaskUncompleted()
                            }
                            _ = repo.toggleChecklistItem(taskId: task.id, itemIndex: index)
                        } label: {
                            Image(systemName: item.isChecked ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(item.isChecked ? TodoColors.todayGreen : .secondary)
                        }
                        .buttonStyle(.borderless)

                        Text(item.displayName)
                            .strikethrough(item.isChecked)
                            .foregroundStyle(item.isChecked ? .secondary : .primary)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        Button {
                            _ = repo.removeChecklistItem(taskId: task.id, itemIndex: index)
                        } label: {
                            Image(systemName: "trash")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.borderless)
                    }
                }

                HStack(spacing: 8) {
                    TextField("添加子步骤…", text: $newStepTitle)
                        .onSubmit {
                            addChecklistStep()
                        }
                    if !newStepTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Button("添加") {
                            addChecklistStep()
                        }
                        .controlSize(.small)
                    }
                }
            }

            Section("备注") {
                TextEditor(text: $noteDraft)
                    .font(.body)
                    .frame(minHeight: 96)
                    .onChange(of: noteDraft) { _, newValue in
                        noteDirty = newValue != TodoJson.extractPlainTextNote(task.value.body)
                    }

                if noteDraft != TodoJson.extractPlainTextNote(task.value.body) {
                    HStack {
                        Spacer()
                        Button("保存备注") {
                            let trimmed = noteDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                            _ = repo.updateTask(
                                taskId: task.id,
                                noteText: .set(trimmed.isEmpty ? nil : noteDraft)
                            )
                            noteDirty = false
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                    }
                }
            }

            Section("图片附件（\(task.value.attachments.count)/20）") {
                let isAuthed = container.authSnapshot.status == .authenticated
                let attachmentsEnabled = container.entitlements?.attachments.enabled ?? true

                TodoAttachmentStripView(
                    task: task,
                    isAuthenticated: isAuthed,
                    attachmentsEnabled: attachmentsEnabled,
                    attachmentManager: container.attachmentManager
                ) { attachment in
                    _ = await container.deleteTaskAttachment(taskId: task.id, attachmentId: attachment.id)
                }

                if let localAttachmentError {
                    Text(localAttachmentError)
                        .font(.caption)
                        .foregroundStyle(TodoColors.overdueRed)
                }

                if isAuthed && attachmentsEnabled {
                    HStack(spacing: 8) {
                        Button {
                            localAttachmentError = nil
                            isAttachmentImporterPresented = true
                        } label: {
                            Label("选择图片…", systemImage: "photo.badge.plus")
                        }
                        .disabled(container.attachmentManager.uploadingTaskIds.contains(task.id.lowercased()))

                        Button {
                            pasteClipboardImage()
                        } label: {
                            Label("粘贴图片", systemImage: "doc.on.clipboard")
                        }
                        .disabled(container.attachmentManager.uploadingTaskIds.contains(task.id.lowercased()))
                    }
                }
            }

            if !task.value.safeLinkedResources.isEmpty {
                Section("参考链接") {
                    ForEach(Array(task.value.safeLinkedResources.enumerated()), id: \.offset) { _, link in
                        if let url = link.safeHttpsURL {
                            Button {
                                openURL(url)
                            } label: {
                                Label(link.displayName ?? url.absoluteString, systemImage: "link")
                                    .lineLimit(1)
                            }
                            .buttonStyle(.link)
                        }
                    }
                }
            }

            Section {
                Button("删除待办", role: .destructive) {
                    isConfirmingDelete = true
                }
            }
        }
        .formStyle(.grouped)
        .onAppear { syncDraftsFromTask(force: true) }
        .onChange(of: task.id) { _, _ in syncDraftsFromTask(force: true) }
        .onChange(of: task.updatedAt) { _, _ in syncDraftsFromTask(force: false) }
        .confirmationDialog("删除这条待办？", isPresented: $isConfirmingDelete, titleVisibility: .visible) {
            Button("删除", role: .destructive) {
                onDeleted(task)
            }
            Button("取消", role: .cancel) {}
        }
        .fileImporter(
            isPresented: $isAttachmentImporterPresented,
            allowedContentTypes: [.png, .jpeg, .webP, .heic, .gif],
            allowsMultipleSelection: false
        ) { result in
            handleImportedAttachment(result)
        }
    }

    private func handleImportedAttachment(_ result: Result<[URL], Error>) {
        switch result {
        case .success(let urls):
            guard let url = urls.first else { return }
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            do {
                let data = try Data(contentsOf: url)
                let taskId = task.id
                let filename = url.lastPathComponent
                Task {
                    _ = await container.uploadTaskAttachment(taskId: taskId, data: data, filename: filename)
                }
            } catch {
                localAttachmentError = "无法读取选中的图片：\(error.localizedDescription)"
            }
        case .failure(let error):
            localAttachmentError = "选择图片失败：\(error.localizedDescription)"
        }
    }

    private func pasteClipboardImage() {
        localAttachmentError = nil
        let pasteboard = NSPasteboard.general
        if let pngData = pasteboard.data(forType: .png) {
            let taskId = task.id
            Task {
                _ = await container.uploadTaskAttachment(taskId: taskId, data: pngData, filename: "clipboard.png")
            }
            return
        }
        if let tiffData = pasteboard.data(forType: .tiff),
           let rep = NSBitmapImageRep(data: tiffData),
           let pngData = rep.representation(using: .png, properties: [:])
        {
            let taskId = task.id
            Task {
                _ = await container.uploadTaskAttachment(taskId: taskId, data: pngData, filename: "clipboard.png")
            }
            return
        }
        if let urls = pasteboard.readObjects(forClasses: [NSURL.self]) as? [URL],
           let imageURL = urls.first(where: { $0.isFileURL }),
           let data = try? Data(contentsOf: imageURL)
        {
            let taskId = task.id
            let filename = imageURL.lastPathComponent
            Task {
                _ = await container.uploadTaskAttachment(taskId: taskId, data: data, filename: filename)
            }
            return
        }
        localAttachmentError = "剪贴板中没有可用的图片内容。"
    }

    private func syncDraftsFromTask(force: Bool = false) {
        if force {
            titleDirty = false
            noteDirty = false
            showCustomDuePicker = false
            showCustomRecurrenceEditor = false
            newCategoryText = ""
            categoryErrorMessage = nil
            notificationDeniedHint = nil
        }
        if force || !titleDirty {
            titleDraft = task.value.title
            titleDirty = false
        }
        if force || !noteDirty {
            noteDraft = TodoJson.extractPlainTextNote(task.value.body)
            noteDirty = false
        }
        reminderDateDraft = TodoDateUtils.parseLocalDateTime(task.value.reminderDateTime)
            ?? Calendar.current.date(byAdding: .hour, value: 1, to: Date())
            ?? Date()
        if !showCustomRecurrenceEditor {
            prepareCustomRecurrenceDraft()
        }
    }

    private func addInspectorCategory(current: [String]) {
        let merged = TodoCategoryHelper.mergeNewCategory(existing: current, rawInput: newCategoryText)
        if let err = merged.error {
            categoryErrorMessage = err
            return
        }
        categoryErrorMessage = nil
        newCategoryText = ""
        guard merged.next != current else { return }
        _ = repo.updateTask(taskId: task.id, categories: .set(merged.next))
    }

    private func prepareCustomRecurrenceDraft() {
        let patternType = task.value.recurrence?.pattern.type.lowercased() ?? ""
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
        customRecurrenceInterval = min(99, max(1, task.value.recurrence?.pattern.interval ?? 1))
        let existingDays = Set((task.value.recurrence?.pattern.daysOfWeek ?? []).map { $0.lowercased() })
        if !existingDays.isEmpty {
            customRecurrenceDays = existingDays
        } else {
            let cal = TodoDateUtils.gregorianCalendar()
            let anchorDate = task.value.dueDateKey.flatMap { TodoDateUtils.date(fromKey: $0, calendar: cal) } ?? Date()
            let weekday = cal.component(.weekday, from: anchorDate)
            let names = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]
            customRecurrenceDays = [names[max(0, min(6, weekday - 1))]]
        }
        let rangeType = task.value.recurrence?.range?.type.lowercased() ?? ""
        let cal = TodoDateUtils.gregorianCalendar()
        if rangeType == "enddate",
           let endStr = task.value.recurrence?.range?.endDate,
           let parsedEnd = TodoDateUtils.date(fromKey: endStr, calendar: cal)
        {
            customRecurrenceEndMode = .endDate
            customRecurrenceEndDate = parsedEnd
        } else if rangeType == "numbered", let count = task.value.recurrence?.range?.numberOfOccurrences {
            customRecurrenceEndMode = .numbered
            customRecurrenceCount = min(999, max(1, count))
        } else {
            customRecurrenceEndMode = .noEnd
            customRecurrenceEndDate = cal.date(byAdding: .day, value: 30, to: Date()) ?? Date()
            customRecurrenceCount = 5
        }
    }

    private func commitTitle() {
        let trimmed = titleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != task.value.title else {
            titleDraft = task.value.title
            titleDirty = false
            return
        }
        _ = repo.updateTask(taskId: task.id, title: trimmed)
        titleDirty = false
    }

    private func addChecklistStep() {
        let trimmed = newStepTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if repo.addChecklistItem(taskId: task.id, displayName: trimmed) != nil {
            newStepTitle = ""
        }
    }

    private func enableReminder() {
        let targetDate = TodoDateUtils.parseLocalDateTime(task.value.reminderDateTime)
            ?? Calendar.current.date(byAdding: .hour, value: 1, to: Date())
            ?? Date()
        reminderDateDraft = targetDate
        let encoded = TodoDateUtils.encodeLocalReminderDateTime(targetDate)
        _ = repo.updateTask(
            taskId: task.id,
            reminderDateTime: .set(encoded),
            isReminderOn: .set(true)
        )
        Task {
            let granted = await container.notificationScheduler.requestAuthorizationIfNeeded()
            if !granted {
                notificationDeniedHint = "未授予系统通知权限，请在「系统设置 → 通知 → 云待办」中允许通知。"
            }
        }
    }
}
