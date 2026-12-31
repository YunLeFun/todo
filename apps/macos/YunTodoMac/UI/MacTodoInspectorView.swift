import AppKit
import SwiftUI
import UniformTypeIdentifiers

enum MacPersonalChecklistHelper {
    struct StepRow: Identifiable, Equatable {
        let id: String
        var item: TodoChecklistItem
    }

    struct StepEditOrigin: Equatable {
        let id: String?
        let displayName: String
        let occurrence: Int
        let wasUniqueId: Bool
    }

    static func captureOrigin(items: [TodoChecklistItem], index: Int) -> StepEditOrigin {
        let item = items[index]
        if let rawId = item.id, !rawId.isEmpty {
            let totalSame = items.filter { $0.id == rawId }.count
            let occurrence = items.prefix(index).filter { $0.id == rawId }.count
            return StepEditOrigin(id: rawId, displayName: item.displayName, occurrence: occurrence, wasUniqueId: totalSame == 1)
        }
        let occurrence = items.prefix(index).filter { ($0.id?.isEmpty != false) && $0.displayName == item.displayName }.count
        return StepEditOrigin(id: nil, displayName: item.displayName, occurrence: occurrence, wasUniqueId: false)
    }

    static func resolveTargetIndex(
        items: [TodoChecklistItem],
        origin: StepEditOrigin
    ) -> (index: Int, useUniqueId: String?)? {
        if let originId = origin.id, !originId.isEmpty {
            let matches = items.indices.filter { items[$0].id == originId }
            if origin.wasUniqueId {
                return matches.count == 1 ? (matches[0], originId) : nil
            }
            guard matches.indices.contains(origin.occurrence),
                  items[matches[origin.occurrence]].displayName == origin.displayName
            else {
                return nil
            }
            return (matches[origin.occurrence], nil)
        }
        var seen = 0
        for idx in items.indices {
            if (items[idx].id?.isEmpty != false) && items[idx].displayName == origin.displayName {
                if seen == origin.occurrence {
                    return (idx, nil)
                }
                seen += 1
            }
        }
        return nil
    }

    static func buildDraftRows(
        from items: [TodoChecklistItem],
        preserving existing: [StepRow]
    ) -> [StepRow] {
        var usedExisting = Set<Int>()
        return items.map { item in
            let explicitId = item.id?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let explicitId, !explicitId.isEmpty {
                let rawCount = items.filter { $0.id == item.id }.count
                if rawCount == 1 {
                    if let matchIdx = existing.indices.first(where: {
                        !usedExisting.contains($0)
                            && existing[$0].item.id == item.id
                            && existing.filter({ $0.item.id == item.id }).count == 1
                    }) {
                        usedExisting.insert(matchIdx)
                        return StepRow(id: existing[matchIdx].id, item: item)
                    }
                    return StepRow(id: "id:\(explicitId)", item: item)
                }
                if let matchIdx = existing.indices.first(where: {
                    !usedExisting.contains($0)
                        && existing[$0].item.id == item.id
                        && existing[$0].item.displayName == item.displayName
                }) {
                    usedExisting.insert(matchIdx)
                    return StepRow(id: existing[matchIdx].id, item: item)
                }
                return StepRow(id: "dup:\(UUID().uuidString.lowercased())", item: item)
            }
            if let matchIdx = existing.indices.first(where: {
                !usedExisting.contains($0)
                    && ($0 < existing.count)
                    && (existing[$0].item.id?.isEmpty != false)
                    && existing[$0].item.displayName == item.displayName
            }) {
                usedExisting.insert(matchIdx)
                return StepRow(id: existing[matchIdx].id, item: item)
            }
            return StepRow(id: "row:\(UUID().uuidString.lowercased())", item: item)
        }
    }
}

private struct MacPersonalStepDragPayload: Codable {
    let taskId: String
    let stepId: String?
    let index: Int

    static let prefix = "yunle-personal-step-json:"

    func encoded() -> String {
        guard let data = try? JSONEncoder().encode(self),
              let json = String(data: data, encoding: .utf8)
        else {
            return ""
        }
        return Self.prefix + json
    }

    static func decode(from raw: String) -> MacPersonalStepDragPayload? {
        guard raw.hasPrefix(prefix),
              let data = String(raw.dropFirst(prefix.count)).data(using: .utf8)
        else {
            return nil
        }
        return try? JSONDecoder().decode(MacPersonalStepDragPayload.self, from: data)
    }
}

struct MacTodoInspectorView: View {
    let task: TodoTaskItem
    @Bindable var container: TodoAppContainer
    let onDeleted: (TodoTaskItem) -> Void

    @Environment(\.openURL) private var openURL

    private enum FocusField: Hashable {
        case title
        case note
        case step(String)
    }

    @FocusState private var focusedField: FocusField?

    @State private var loadedTaskId: String = ""
    @State private var loadedUid: String = ""
    @State private var titleDraft: String = ""
    @State private var lastSyncedTitle: String = ""
    @State private var titleDirty: Bool = false
    @State private var noteDraft: String = ""
    @State private var lastSyncedNote: String = ""
    @State private var noteDirty: Bool = false
    @State private var isSyncingFromTask: Bool = false
    @State private var textSaveTask: Task<Void, Never>?
    @State private var didDelete: Bool = false
    @State private var newStepTitle: String = ""
    @State private var checklistRows: [MacPersonalChecklistHelper.StepRow] = []
    @State private var stepNameDrafts: [String: String] = [:]
    @State private var stepEditOriginals: [String: MacPersonalChecklistHelper.StepEditOrigin] = [:]
    @State private var stepErrorMessage: String? = nil
    @State private var dropTargetStepIndex: Int?
    @State private var newTagText: String = ""
    @State private var tagErrorMessage: String? = nil
    @State private var showCustomDuePicker: Bool = false
    @State private var showCustomRecurrenceEditor: Bool = false
    @State private var customRecurrenceUnit: TodoCustomRecurrenceUnit = .weekly
    @State private var customRecurrenceInterval: Int = 1
    @State private var customRecurrenceDays: Set<String> = ["monday"]
    @State private var customRecurrenceEndMode: TodoCustomRecurrenceEndMode = .noEnd
    @State private var customRecurrenceEndDate: Date = Date()
    @State private var customRecurrenceCount: Int = 5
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
                        if repo.toggleTaskCompleted(taskId: task.id)?.value.isCompleted == false {
                            TodoFeedbackEngine.shared.playTaskUncompleted()
                        }
                    }

                    MacInspectorTitleField(text: $titleDraft)
                        .focused($focusedField, equals: .title)
                        .onChange(of: titleDraft) { _, newValue in
                            guard !isSyncingFromTask else { return }
                            if newValue != lastSyncedTitle {
                                titleDirty = true
                                scheduleTextAutoSave()
                            }
                        }
                        .onSubmit {
                            flushTitle(revertIfEmpty: true)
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

                if !task.value.isCompleted && task.value.status.secondaryStatusLabel != nil {
                    LabeledContent("状态") {
                        TaskStatusBadge(status: task.value.status)
                    }
                    .accessibilityIdentifier("mac_task_detail_status_badge")
                }
            }

            Section("计划与提醒") {
                if let draft = writingDraftURL(in: noteDraft) {
                    Link("回到云栈继续写", destination: draft)
                        .accessibilityIdentifier("openWritingDraft")
                }
                Toggle("添加到「我的一天」", isOn: Binding(
                    get: { inMyDay },
                    set: { _ in
                        _ = repo.toggleTaskMyDay(taskId: task.id, today: today)
                    }
                ))

                MacDueDatePickerBlock(
                    dueDateKey: task.value.dueDateKey,
                    today: today,
                    isPopoverPresented: $showCustomDuePicker,
                    accessibilityPrefix: "mac_inspector_due"
                ) { nextKey in
                    _ = repo.updateTask(taskId: task.id, dueDateKey: .set(nextKey))
                }

                Toggle("到点提醒", isOn: Binding(
                    get: { task.value.hasActiveReminder },
                    set: { enable in
                        if enable {
                            enableReminder()
                        } else {
                            notificationDeniedHint = nil
                            _ = repo.updateTask(
                                taskId: task.id,
                                reminders: .set([])
                            )
                        }
                    }
                ))

                let currentReminders = task.value.effectiveReminders
                if !currentReminders.isEmpty {
                    let eveningPreset = TodoDateUtils.nextEveningReminderPreset(now: today)
                    VStack(alignment: .leading, spacing: 8) {
                        FlowLayout(spacing: 6, lineSpacing: 6) {
                            Button("1小时后") {
                                addOrReplaceReminderDate(Date().addingTimeInterval(3600))
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .accessibilityIdentifier("mac_inspector_reminder_1h")

                            Button(eveningPreset.label) {
                                addOrReplaceReminderDate(eveningPreset.date)
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .accessibilityIdentifier("mac_inspector_reminder_evening")

                            Button("明早 09:00") {
                                let cal = MacCalendarGrid.displayCalendar()
                                addOrReplaceReminderDate(MacCalendarGrid.presetDate(daysFromToday: 1, hour: 9, minute: 0, calendar: cal))
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .accessibilityIdentifier("mac_inspector_reminder_tomorrow_morning")
                        }

                        ForEach(Array(currentReminders.enumerated()), id: \.element.id) { idx, entry in
                            let entryDate = TodoDateUtils.parseLocalDateTime(entry.asDateTime) ?? reminderDateDraft
                            let entryBinding = Binding<Date>(
                                get: { entryDate },
                                set: { next in updateReminderEntry(id: entry.id, date: next) }
                            )
                            HStack(spacing: 6) {
                                MacDatePickerButton(
                                    selection: entryBinding,
                                    usesRelativeLabels: true,
                                    presetMode: .standard,
                                    preservesTimeOfDay: true,
                                    arrowEdge: .leading,
                                    dismissToken: "\(task.id)-\(entry.id)",
                                    accessibilityIdentifier: idx == 0 ? "mac_inspector_reminder_date_button" : "mac_inspector_reminder_date_button_\(idx)"
                                )
                                Spacer(minLength: 4)
                                DatePicker("提醒时刻", selection: entryBinding, displayedComponents: .hourAndMinute)
                                    .labelsHidden()
                                    .datePickerStyle(.stepperField)
                                    .accessibilityIdentifier(idx == 0 ? "mac_inspector_reminder_time_picker" : "mac_inspector_reminder_time_picker_\(idx)")
                                Button {
                                    removeReminderEntry(id: entry.id)
                                } label: {
                                    Image(systemName: "minus.circle")
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                                .help("删除此提醒")
                                .accessibilityIdentifier("mac_inspector_remove_reminder_\(idx)")
                            }
                        }

                        if currentReminders.count < TodoReminderEntry.maxPerTask {
                            Button {
                                addNextReminderEntry()
                            } label: {
                                Label(
                                    "添加提醒（\(currentReminders.count)/\(TodoReminderEntry.maxPerTask)）",
                                    systemImage: "plus.circle"
                                )
                                .font(.caption)
                            }
                            .buttonStyle(.borderless)
                            .accessibilityIdentifier("mac_inspector_add_reminder")
                        }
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
                            MacDatePickerRow(
                                title: "结束日期",
                                selection: $customRecurrenceEndDate,
                                usesRelativeLabels: false,
                                presetMode: .todayOnly,
                                dismissToken: task.id,
                                accessibilityIdentifier: "mac_inspector_recurrence_end_date_button"
                            )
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

            let taskTags = TodoTagHelper.readTaskTags(task.value.tags)
            MacInspectorTagsSection(
                tags: taskTags,
                availableTags: TodoTagHelper.availableTags(from: repo.snapshot.tasks),
                draft: $newTagText,
                error: $tagErrorMessage
            ) { next in
                _ = repo.updateTask(taskId: task.id, tags: .set(next))
            }

            Section("子步骤（\(task.value.checklistDone)/\(task.value.checklistTotal)）") {
                let stepCount = checklistRows.count
                ForEach(Array(checklistRows.enumerated()), id: \.element.id) { index, row in
                    let item = row.item
                    let rowId = row.id
                    MacInspectorChecklistRow(
                        stepKey: rowId,
                        displayName: item.displayName,
                        isChecked: item.isChecked,
                        draftText: Binding(
                            get: { stepNameDrafts[rowId] ?? item.displayName },
                            set: { next in
                                if stepEditOriginals[rowId] == nil {
                                    stepEditOriginals[rowId] = MacPersonalChecklistHelper.captureOrigin(
                                        items: task.value.checklistItems,
                                        index: index
                                    )
                                }
                                stepNameDrafts[rowId] = next
                                if stepErrorMessage != nil, next.trimmingCharacters(in: .whitespacesAndNewlines).unicodeScalars.count <= 512 {
                                    stepErrorMessage = nil
                                }
                            }
                        ),
                        focusedField: $focusedField,
                        focusValue: .step(rowId),
                        canReorder: stepCount > 1,
                        canMoveUp: index > 0,
                        canMoveDown: index < stepCount - 1,
                        idPrefix: "mac_step",
                        onToggle: {
                            guard let liveIdx = task.value.checklistItems.indices.contains(index) ? index : nil,
                                  let updated = repo.toggleChecklistItem(taskId: task.id, itemIndex: liveIdx),
                                  updated.value.checklistItems.indices.contains(liveIdx) else { return }
                            if updated.value.checklistItems[liveIdx].isChecked {
                                TodoFeedbackEngine.shared.playSubtaskCompleted()
                            } else {
                                TodoFeedbackEngine.shared.playSubtaskUncompleted()
                            }
                        },
                        onSubmit: {
                            if flushStepName(rowId) {
                                focusedField = nil
                            }
                        },
                        onRevert: {
                            stepNameDrafts[rowId] = nil
                            stepEditOriginals[rowId] = nil
                            stepErrorMessage = nil
                            focusedField = nil
                        },
                        onMoveUp: {
                            _ = repo.moveChecklistItem(taskId: task.id, fromIndex: index, toIndex: index - 1)
                        },
                        onMoveDown: {
                            _ = repo.moveChecklistItem(taskId: task.id, fromIndex: index, toIndex: index + 1)
                        },
                        onDelete: {
                            stepNameDrafts[rowId] = nil
                            stepEditOriginals[rowId] = nil
                            stepErrorMessage = nil
                            _ = repo.removeChecklistItem(taskId: task.id, itemIndex: index)
                        }
                    )
                    .padding(.vertical, 2)
                    .padding(.horizontal, 4)
                    .background(
                        RoundedRectangle(cornerRadius: 6)
                            .stroke(
                                dropTargetStepIndex == index ? TodoColors.accent : Color.clear,
                                lineWidth: 1.5
                            )
                    )
                    .accessibilityIdentifier("mac_step_row_\(rowId)")
                    .conditionalDraggable(
                        focusedField != .step(rowId),
                        payload: MacPersonalStepDragPayload(taskId: task.id, stepId: item.id, index: index).encoded()
                    ) {
                        Text(item.displayName)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 6))
                    }
                    .dropDestination(for: String.self) { items, _ in
                        defer {
                            dropTargetStepIndex = nil
                        }
                        guard let raw = items.first,
                              let payload = MacPersonalStepDragPayload.decode(from: raw),
                              payload.taskId == task.id
                        else {
                            return false
                        }
                        let currentItems = task.value.checklistItems
                        let sourceIndex: Int?
                        if let payloadStepId = payload.stepId,
                           !payloadStepId.isEmpty,
                           currentItems.filter({ $0.id == payloadStepId }).count == 1
                        {
                            sourceIndex = currentItems.firstIndex(where: { $0.id == payloadStepId })
                        } else if currentItems.indices.contains(payload.index) {
                            sourceIndex = payload.index
                        } else {
                            sourceIndex = nil
                        }
                        guard let resolvedSource = sourceIndex,
                              currentItems.indices.contains(index),
                              resolvedSource != index
                        else {
                            return false
                        }
                        return repo.moveChecklistItem(taskId: task.id, fromIndex: resolvedSource, toIndex: index) != nil
                    } isTargeted: { targeted in
                        if targeted {
                            dropTargetStepIndex = index
                        } else if dropTargetStepIndex == index {
                            dropTargetStepIndex = nil
                        }
                    }
                }

                if let stepErrorMessage {
                    Text(stepErrorMessage)
                        .font(.caption)
                        .foregroundStyle(TodoColors.overdueRed)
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
                MacInspectorNoteEditor(text: $noteDraft)
                    .focused($focusedField, equals: .note)
                    .onChange(of: noteDraft) { _, newValue in
                        guard !isSyncingFromTask else { return }
                        if newValue != lastSyncedNote {
                            noteDirty = true
                            scheduleTextAutoSave()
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
            } footer: {
                let createdLabel = TodoTimestampFormatter.formatDetailTimestamp(task.createdAt)
                let updatedLabel = TodoTimestampFormatter.formatDetailTimestamp(task.updatedAt)
                if createdLabel != nil || updatedLabel != nil {
                    VStack(alignment: .leading, spacing: 2) {
                        if let createdLabel {
                            Text("创建于 \(createdLabel)")
                                .accessibilityIdentifier("mac_inspector_created_at")
                        }
                        if let updatedLabel {
                            Text("更新于 \(updatedLabel)")
                                .accessibilityIdentifier("mac_inspector_updated_at")
                        }
                        Text("修改将自动保存")
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
                    .padding(.top, 4)
                }
            }
        }
        .macTaskInspectorForm()
        .onAppear {
            loadedTaskId = task.id
            loadedUid = repo.activeUid
            didDelete = false
            syncDraftsFromTask(force: true)
        }
        .onChange(of: focusedField) { previous, current in
            if previous == .title && current != .title {
                flushTitle(revertIfEmpty: true)
            } else if previous == .note && current != .note {
                flushNote()
            } else if case .step(let key) = previous, current != .step(key) {
                _ = flushStepName(key)
            }
        }
        .onChange(of: task.id) { _, nextId in
            textSaveTask?.cancel()
            if !loadedTaskId.isEmpty && loadedTaskId != nextId && !didDelete {
                flushTextDraftsFor(taskId: loadedTaskId, expectedUid: loadedUid, revertEmptyTitle: true)
            }
            loadedTaskId = nextId
            loadedUid = repo.activeUid
            didDelete = false
            syncDraftsFromTask(force: true)
        }
        .onChange(of: task.updatedAt) { _, _ in syncDraftsFromTask(force: false) }
        .onChange(of: task.value.checklistItems) { _, nextItems in
            let nextRows = MacPersonalChecklistHelper.buildDraftRows(from: nextItems, preserving: checklistRows)
            checklistRows = nextRows
            let validKeys = Set(nextRows.map(\.id))
            stepNameDrafts = stepNameDrafts.filter { validKeys.contains($0.key) }
            stepEditOriginals = stepEditOriginals.filter { validKeys.contains($0.key) }
        }
        .onDisappear {
            textSaveTask?.cancel()
            if !loadedTaskId.isEmpty && !didDelete {
                flushTextDraftsFor(taskId: loadedTaskId, expectedUid: loadedUid, revertEmptyTitle: true)
            }
        }
        .confirmationDialog("删除这条待办？", isPresented: $isConfirmingDelete, titleVisibility: .visible) {
            Button("删除", role: .destructive) {
                textSaveTask?.cancel()
                didDelete = true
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
        isSyncingFromTask = true
        defer { isSyncingFromTask = false }
        if force {
            dropTargetStepIndex = nil
            stepNameDrafts.removeAll()
            stepEditOriginals.removeAll()
            stepErrorMessage = nil
            checklistRows = MacPersonalChecklistHelper.buildDraftRows(from: task.value.checklistItems, preserving: [])
            titleDirty = false
            noteDirty = false
            showCustomDuePicker = false
            showCustomRecurrenceEditor = false
            newTagText = ""
            tagErrorMessage = nil
            notificationDeniedHint = nil
        } else {
            let nextRows = MacPersonalChecklistHelper.buildDraftRows(from: task.value.checklistItems, preserving: checklistRows)
            checklistRows = nextRows
            let validKeys = Set(nextRows.map(\.id))
            stepNameDrafts = stepNameDrafts.filter { validKeys.contains($0.key) }
            stepEditOriginals = stepEditOriginals.filter { validKeys.contains($0.key) }
        }
        let serverTitle = task.value.title
        let preserveFocusedTrailingSpace =
            !force &&
            focusedField == .title &&
            !titleDirty &&
            titleDraft.trimmingCharacters(in: .whitespacesAndNewlines) == serverTitle.trimmingCharacters(in: .whitespacesAndNewlines) &&
            titleDraft != serverTitle
        if force || (!titleDirty && !preserveFocusedTrailingSpace) {
            titleDraft = serverTitle
            titleDirty = false
        }
        lastSyncedTitle = serverTitle

        let serverNote = TodoJson.extractPlainTextNote(task.value.body)
        let preserveFocusedNoteWhitespace =
            !force &&
            focusedField == .note &&
            !noteDirty &&
            noteDraft.trimmingCharacters(in: .whitespacesAndNewlines) == serverNote.trimmingCharacters(in: .whitespacesAndNewlines) &&
            noteDraft != serverNote
        if force || (!noteDirty && !preserveFocusedNoteWhitespace) {
            noteDraft = serverNote
            noteDirty = false
        }
        lastSyncedNote = serverNote
        reminderDateDraft = TodoDateUtils.parseLocalDateTime(task.value.reminderDateTime)
            ?? Calendar.current.date(byAdding: .hour, value: 1, to: Date())
            ?? Date()
        if !showCustomRecurrenceEditor {
            prepareCustomRecurrenceDraft()
        }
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

    private func scheduleTextAutoSave() {
        textSaveTask?.cancel()
        textSaveTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 500_000_000)
            guard !Task.isCancelled else { return }
            flushTitle(revertIfEmpty: false)
            flushNote()
        }
    }

    private func flushTitle(revertIfEmpty: Bool) {
        guard !didDelete, !loadedTaskId.isEmpty, repo.activeUid == loadedUid, titleDirty else { return }
        let trimmed = titleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let serverTitle = lastSyncedTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            if revertIfEmpty {
                isSyncingFromTask = true
                titleDraft = lastSyncedTitle
                isSyncingFromTask = false
                titleDirty = false
            }
            return
        }
        if trimmed == serverTitle {
            if revertIfEmpty && titleDraft != trimmed {
                isSyncingFromTask = true
                titleDraft = trimmed
                isSyncingFromTask = false
            }
            titleDirty = false
            return
        }
        if repo.updateTask(taskId: loadedTaskId, title: trimmed) != nil {
            lastSyncedTitle = trimmed
            if revertIfEmpty && titleDraft != trimmed {
                isSyncingFromTask = true
                titleDraft = trimmed
                isSyncingFromTask = false
            }
            titleDirty = titleDraft.trimmingCharacters(in: .whitespacesAndNewlines) != trimmed
        }
    }

    private func flushNote() {
        guard !didDelete, !loadedTaskId.isEmpty, repo.activeUid == loadedUid, noteDirty else { return }
        if noteDraft == lastSyncedNote {
            noteDirty = false
            return
        }
        let submitted = noteDraft
        let trimmed = submitted.trimmingCharacters(in: .whitespacesAndNewlines)
        if repo.updateTask(taskId: loadedTaskId, noteText: .set(trimmed.isEmpty ? nil : submitted)) != nil {
            lastSyncedNote = trimmed.isEmpty ? "" : submitted
            noteDirty = noteDraft != submitted
        }
    }

    private func flushTextDraftsFor(taskId: String, expectedUid: String, revertEmptyTitle: Bool) {
        guard repo.activeUid == expectedUid else { return }
        if titleDirty {
            let trimmed = titleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty && trimmed != lastSyncedTitle.trimmingCharacters(in: .whitespacesAndNewlines) {
                _ = repo.updateTask(taskId: taskId, title: trimmed)
            } else if revertEmptyTitle {
                isSyncingFromTask = true
                titleDraft = lastSyncedTitle
                isSyncingFromTask = false
            }
            titleDirty = false
        }
        if noteDirty {
            if noteDraft != lastSyncedNote {
                let trimmed = noteDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                _ = repo.updateTask(taskId: taskId, noteText: .set(trimmed.isEmpty ? nil : noteDraft))
            }
            noteDirty = false
        }
        for key in Array(stepNameDrafts.keys) {
            _ = flushStepName(key, taskId: taskId, expectedUid: expectedUid)
        }
        stepNameDrafts.removeAll()
        stepEditOriginals.removeAll()
        stepErrorMessage = nil
    }

    @discardableResult
    private func flushStepName(
        _ rowId: String,
        taskId overrideTaskId: String? = nil,
        expectedUid: String? = nil
    ) -> Bool {
        guard !didDelete, let draft = stepNameDrafts[rowId] else { return true }
        let tid = overrideTaskId ?? loadedTaskId
        let uid = expectedUid ?? loadedUid
        guard !tid.isEmpty, repo.activeUid == uid else { return false }
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            stepNameDrafts[rowId] = nil
            stepEditOriginals[rowId] = nil
            stepErrorMessage = nil
            return true
        }
        let scalarCount = trimmed.unicodeScalars.count
        if scalarCount > 512 {
            stepErrorMessage = "子步骤最多 512 个字符（当前 \(scalarCount)）"
            return false
        }
        guard let currentTask = repo.getTask(taskId: tid) else {
            stepNameDrafts[rowId] = nil
            stepEditOriginals[rowId] = nil
            stepErrorMessage = nil
            return true
        }
        let items = currentTask.value.checklistItems
        guard let origin = stepEditOriginals[rowId],
              let target = MacPersonalChecklistHelper.resolveTargetIndex(items: items, origin: origin)
        else {
            stepNameDrafts[rowId] = nil
            stepEditOriginals[rowId] = nil
            stepErrorMessage = nil
            return true
        }
        let index = target.index
        let useIdRename = target.useUniqueId
        if items[index].displayName == trimmed {
            stepNameDrafts[rowId] = nil
            stepEditOriginals[rowId] = nil
            stepErrorMessage = nil
            return true
        }
        let saved: Bool
        if let stepId = useIdRename {
            saved = repo.updateTask(taskId: tid, checklistChanges: [.renamed(id: stepId, displayName: trimmed)]) != nil
        } else {
            var nextItems = items
            nextItems[index].displayName = trimmed
            saved = repo.updateTask(taskId: tid, checklistItems: .set(nextItems)) != nil
        }
        if saved {
            stepNameDrafts[rowId] = nil
            stepEditOriginals[rowId] = nil
            stepErrorMessage = nil
        }
        return saved
    }

    private func addChecklistStep() {
        let trimmed = newStepTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if repo.addChecklistItem(taskId: task.id, displayName: trimmed) != nil {
            newStepTitle = ""
        }
    }

    private func applyReminderDate(_ nextDate: Date) {
        reminderDateDraft = nextDate
        let encoded = TodoDateUtils.encodeLocalReminderDateTime(nextDate)
        _ = repo.updateTask(
            taskId: task.id,
            reminders: .set([
                TodoReminderEntry(id: TodoReminderEntry.primaryId, dateTime: encoded.dateTime, timeZone: encoded.timeZone),
            ])
        )
    }

    private func addOrReplaceReminderDate(_ nextDate: Date) {
        reminderDateDraft = nextDate
        let encoded = TodoDateUtils.encodeLocalReminderDateTime(nextDate)
        var nextList = task.value.effectiveReminders
        let newEntry = TodoReminderEntry(id: UUID().uuidString.lowercased(), dateTime: encoded.dateTime, timeZone: encoded.timeZone)
        if nextList.count < TodoReminderEntry.maxPerTask {
            nextList.append(newEntry)
        } else {
            nextList[nextList.count - 1] = newEntry
        }
        _ = repo.updateTask(taskId: task.id, reminders: .set(nextList))
    }

    private func addNextReminderEntry() {
        let current = task.value.effectiveReminders
        guard current.count < TodoReminderEntry.maxPerTask else { return }
        let lastDate = current.last.flatMap { TodoDateUtils.parseLocalDateTime($0.asDateTime) }
        let baseDate = (lastDate.map { $0 > Date() ? $0 : Date() } ?? Date()).addingTimeInterval(3600)
        addOrReplaceReminderDate(baseDate)
    }

    private func updateReminderEntry(id: String, date: Date) {
        reminderDateDraft = date
        let encoded = TodoDateUtils.encodeLocalReminderDateTime(date)
        let nextList = task.value.effectiveReminders.map { entry in
            entry.id == id
                ? TodoReminderEntry(id: entry.id, dateTime: encoded.dateTime, timeZone: encoded.timeZone)
                : entry
        }
        _ = repo.updateTask(taskId: task.id, reminders: .set(nextList))
    }

    private func removeReminderEntry(id: String) {
        let nextList = task.value.effectiveReminders.filter { $0.id != id }
        _ = repo.updateTask(taskId: task.id, reminders: .set(nextList))
    }

    private func enableReminder() {
        let targetDate = TodoDateUtils.parseLocalDateTime(task.value.reminderDateTime)
            ?? Calendar.current.date(byAdding: .hour, value: 1, to: Date())
            ?? Date()
        applyReminderDate(targetDate)
        Task {
            let granted = await container.notificationScheduler.requestAuthorizationIfNeeded()
            if !granted {
                notificationDeniedHint = "未授予系统通知权限，请在「系统设置 → 通知 → 云待办」中允许通知。"
            }
        }
    }
}
