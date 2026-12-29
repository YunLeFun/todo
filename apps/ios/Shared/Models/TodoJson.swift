import Foundation

/// Lossless JSON codec for `/v1/todos` wire payloads.
/// Preserves unknown fields (`checklistItems`, `linkedResources`, `recurrence`, `group`, etc.) across round-trips.
nonisolated enum TodoJson {
    static let maxMutationJsonbBytes = 65_536
    static let maxTaskPayloadBytes = maxMutationJsonbBytes

    // MARK: - PG jsonb::text byte estimator

    static func estimatePgJsonbTextBytes(_ json: String) -> Int? {
        guard let data = json.data(using: .utf8),
              let parsed = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
        else {
            return nil
        }
        return estimateValueBytes(parsed)
    }

    static func fitsMutationPayloadLimit(_ json: String) -> Bool {
        guard let bytes = estimatePgJsonbTextBytes(json) else { return false }
        return bytes <= maxMutationJsonbBytes
    }

    private static func estimateValueBytes(_ value: Any?) -> Int {
        guard let value else { return 4 }
        if value is NSNull {
            return 4
        }
        if let dict = value as? [String: Any] {
            var total = 2
            var first = true
            for (key, nested) in dict {
                if !first { total += 2 }
                first = false
                total += pgJsonStringBytes(key) + 2 + estimateValueBytes(nested)
            }
            return total
        }
        if let array = value as? [Any] {
            var total = 2
            for (index, item) in array.enumerated() {
                if index > 0 { total += 2 }
                total += estimateValueBytes(item)
            }
            return total
        }
        if let str = value as? String {
            return pgJsonStringBytes(str)
        }
        if let num = value as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                return num.boolValue ? 4 : 5
            }
            return num.stringValue.utf8.count
        }
        return pgJsonStringBytes(String(describing: value))
    }

    private static func pgJsonStringBytes(_ s: String) -> Int {
        var bytes = 2
        for scalar in s.unicodeScalars {
            let cp = scalar.value
            switch cp {
            case 0x22, 0x5C, 0x08, 0x0C, 0x0A, 0x0D, 0x09:
                bytes += 2
            case 0x00 ..< 0x20:
                bytes += 6
            case 0x20 ..< 0x80:
                bytes += 1
            case 0x80 ..< 0x800:
                bytes += 2
            case 0x800 ..< 0x10000:
                bytes += 3
            default:
                bytes += 4
            }
        }
        return bytes
    }

    // MARK: - Parsing & Encoding helpers

    static func jsonObject(from rawJson: String) -> [String: Any]? {
        guard let data = rawJson.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            return nil
        }
        return dict
    }

    static func jsonString(from object: Any) -> String? {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes])
        else {
            return nil
        }
        return String(data: data, encoding: .utf8)
    }

    static func parseListValue(_ rawJson: String) -> TodoListValue? {
        guard let obj = jsonObject(from: rawJson) else { return nil }
        let title = (obj["title"] as? String) ?? ""
        let groupObj = obj["group"] as? [String: Any]
        let groupId = (groupObj?["id"] as? String).flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
        let groupName = (groupObj?["name"] as? String).flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
        return TodoListValue(
            title: title,
            groupId: groupId,
            groupName: groupName,
            rawJson: rawJson
        )
    }

    static func parseTaskValue(_ rawJson: String) -> TodoTaskValue? {
        guard let obj = jsonObject(from: rawJson) else { return nil }
        let title = (obj["title"] as? String) ?? ""
        let status = TodoStatus.fromWire(obj["status"] as? String)
        let listId = (obj["listId"] as? String).flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0.lowercased() }
        let importance = TodoImportance.fromWire(obj["importance"] as? String)
        let body = parseBody(obj["body"])
        let dueDateTime = parseDateTime(obj["dueDateTime"] as? [String: Any])
        let completedDateTime = parseDateTime(obj["completedDateTime"] as? [String: Any])
        let reminderDateTime = parseDateTime(obj["reminderDateTime"] as? [String: Any])
        let additionalReminders = parseAdditionalReminders(obj["additionalReminders"] as? [Any])
        let isReminderOn = (obj["isReminderOn"] as? Bool)
            ?? ((obj["isReminderOn"] as? NSNumber)?.boolValue ?? (reminderDateTime != nil || !additionalReminders.isEmpty))
        let recurrence = parseRecurrence(obj["recurrence"] as? [String: Any])
        let myDayDate = (obj["myDayDate"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .nonEmpty
        let tags = ((obj["tags"] as? [Any]) ?? (obj["categories"] as? [Any]))?.compactMap { $0 as? String } ?? []
        let checklistItems = parseChecklistItems(obj["checklistItems"] as? [Any])
        let linkedResources = parseLinkedResources(obj["linkedResources"] as? [Any])
        let attachments = parseAttachments(obj["attachments"] as? [Any])
        let sortOrder = parseSortOrder(obj["sortOrder"])
        let hasNote = !extractPlainTextNote(body).isEmpty
        return TodoTaskValue(
            title: title,
            status: status,
            listId: listId,
            importance: importance,
            body: body,
            dueDateTime: dueDateTime,
            completedDateTime: completedDateTime,
            reminderDateTime: reminderDateTime,
            isReminderOn: isReminderOn,
            additionalReminders: additionalReminders,
            recurrence: recurrence,
            myDayDate: myDayDate,
            tags: tags,
            checklistItems: checklistItems,
            linkedResources: linkedResources,
            attachments: attachments,
            sortOrder: sortOrder,
            hasNote: hasNote,
            rawJson: rawJson
        )
    }

    static func buildListJson(
        title: String,
        existingRawJson: String? = nil,
        group: OptionalPatch<TodoListGroupRef?> = .unchanged
    ) -> String {
        var out: [String: Any] = ["title": title.trimmingCharacters(in: .whitespacesAndNewlines)]
        let resolvedGroup: TodoListGroupRef?
        switch group {
        case .set(let ref):
            if let ref {
                let name = ref.name.trimmingCharacters(in: .whitespacesAndNewlines)
                if !ref.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !name.isEmpty {
                    resolvedGroup = TodoListGroupRef(id: ref.id, name: name)
                } else {
                    resolvedGroup = nil
                }
            } else {
                resolvedGroup = nil
            }
        case .unchanged:
            if let existingRawJson,
               let existingObj = jsonObject(from: existingRawJson),
               let g = existingObj["group"] as? [String: Any],
               let gid = g["id"] as? String,
               let gname = g["name"] as? String,
               !gid.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               !gname.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            {
                resolvedGroup = TodoListGroupRef(id: gid, name: gname)
            } else {
                resolvedGroup = nil
            }
        }
        if let resolvedGroup {
            out["group"] = [
                "id": resolvedGroup.id,
                "name": resolvedGroup.name,
            ]
        }
        return jsonString(from: out) ?? "{\"title\":\"\"}"
    }

    static func buildNewTaskJson(
        title: String,
        listId: String? = nil,
        importance: TodoImportance = .normal,
        dueDateKey: String? = nil,
        noteText: String? = nil,
        reminderDateTime: TodoDateTime? = nil,
        isReminderOn: Bool = false,
        additionalReminders: [TodoReminderEntry] = [],
        recurrence: TodoRecurrence? = nil,
        myDayDate: String? = nil,
        tags: [String] = [],
        checklistItems: [TodoChecklistItem] = [],
        linkedResources: [TodoLinkedResource] = [],
        sortOrder: Double? = nil
    ) -> String {
        var obj: [String: Any] = [
            "title": title.trimmingCharacters(in: .whitespacesAndNewlines),
            "status": TodoStatus.notStarted.rawValue,
        ]
        if let listId = listId?.trimmingCharacters(in: .whitespacesAndNewlines), !listId.isEmpty {
            obj["listId"] = listId.lowercased()
        }
        if importance != .normal {
            obj["importance"] = importance.rawValue
        }
        if let dueDateKey = dueDateKey?.trimmingCharacters(in: .whitespacesAndNewlines), !dueDateKey.isEmpty {
            obj["dueDateTime"] = encodeDueDate(dueDateKey)
        }
        if let trimmedNote = noteText?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmedNote.isEmpty {
            obj["body"] = encodeTextBody(trimmedNote)
        }
        if isReminderOn, (reminderDateTime != nil || !additionalReminders.isEmpty) {
            var inputs: [TodoReminderEntry] = []
            if let reminderDateTime {
                inputs.append(TodoReminderEntry(id: TodoReminderEntry.primaryId, dateTime: reminderDateTime.dateTime, timeZone: reminderDateTime.timeZone))
            }
            inputs.append(contentsOf: additionalReminders)
            let normalized = TodoReminderNormalizer.normalize(inputs)
            if normalized.isReminderOn, let primary = normalized.primary {
                obj["isReminderOn"] = true
                obj["reminderDateTime"] = encodeDateTime(primary)
                if !normalized.additional.isEmpty {
                    obj["additionalReminders"] = encodeAdditionalReminders(normalized.additional)
                }
            }
        }
        if let recurrence, let recObj = jsonObject(from: recurrence.rawJson) {
            obj["recurrence"] = recObj
        }
        if let myDayDate = myDayDate?.trimmingCharacters(in: .whitespacesAndNewlines), !myDayDate.isEmpty {
            obj["myDayDate"] = myDayDate
        }
        let normalizedTags = TodoTagHelper.readTaskTags(tags)
        if !normalizedTags.isEmpty {
            obj["tags"] = normalizedTags
        }
        if !checklistItems.isEmpty {
            let encoded = encodeChecklistArray(checklistItems, existingRawChecklist: nil)
            if !encoded.isEmpty {
                obj["checklistItems"] = encoded
            }
        }
        if !linkedResources.isEmpty {
            let encoded = linkedResources.compactMap { encodeLinkedResource($0) }
            if !encoded.isEmpty {
                obj["linkedResources"] = encoded
            }
        }
        if let sortOrder, sortOrder.isFinite {
            obj["sortOrder"] = sortOrder
        }
        return jsonString(from: obj) ?? "{\"title\":\"\",\"status\":\"notStarted\"}"
    }

    static func updateTaskJson(
        existingRawJson: String,
        title: String? = nil,
        status: TodoStatus? = nil,
        listId: OptionalPatch<String?> = .unchanged,
        importance: TodoImportance? = nil,
        dueDateKey: OptionalPatch<String?> = .unchanged,
        noteText: OptionalPatch<String?> = .unchanged,
        reminderDateTime: OptionalPatch<TodoDateTime?> = .unchanged,
        isReminderOn: OptionalPatch<Bool> = .unchanged,
        additionalReminders: OptionalPatch<[TodoReminderEntry]> = .unchanged,
        reminders: OptionalPatch<[TodoReminderEntry]> = .unchanged,
        recurrence: OptionalPatch<TodoRecurrence?> = .unchanged,
        myDayDate: OptionalPatch<String?> = .unchanged,
        tags: OptionalPatch<[String]> = .unchanged,
        checklistItems: OptionalPatch<[TodoChecklistItem]> = .unchanged,
        sortOrder: OptionalPatch<Double?> = .unchanged,
        nowIso: String = TodoDateUtils.iso8601NowString()
    ) -> String {
        var obj = jsonObject(from: existingRawJson) ?? [:]

        if let title {
            obj["title"] = title.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        if let status {
            obj["status"] = status.rawValue
            if status == .completed {
                if obj["completedDateTime"] as? [String: Any] == nil {
                    obj["completedDateTime"] = [
                        "dateTime": nowIso,
                        "timeZone": "UTC",
                    ]
                }
            } else {
                obj.removeValue(forKey: "completedDateTime")
            }
        }

        switch listId {
        case .set(let nextListId):
            if let nextListId = nextListId?.trimmingCharacters(in: .whitespacesAndNewlines), !nextListId.isEmpty {
                obj["listId"] = nextListId.lowercased()
            } else {
                obj.removeValue(forKey: "listId")
            }
        case .unchanged:
            break
        }

        if let importance {
            obj["importance"] = importance.rawValue
        }

        switch dueDateKey {
        case .set(let nextDueDateKey):
            if let nextDueDateKey = nextDueDateKey?.trimmingCharacters(in: .whitespacesAndNewlines), !nextDueDateKey.isEmpty {
                obj["dueDateTime"] = encodeDueDate(nextDueDateKey)
            } else {
                obj.removeValue(forKey: "dueDateTime")
            }
        case .unchanged:
            break
        }

        switch noteText {
        case .set(let nextNote):
            let trimmed = nextNote?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if trimmed.isEmpty {
                obj.removeValue(forKey: "body")
            } else {
                obj["body"] = encodeTextBody(nextNote ?? trimmed)
            }
        case .unchanged:
            break
        }

        switch reminders {
        case .set(let nextList):
            let normalized = TodoReminderNormalizer.normalize(nextList)
            if normalized.isReminderOn, let primary = normalized.primary {
                obj["isReminderOn"] = true
                obj["reminderDateTime"] = encodeDateTime(primary)
                if !normalized.additional.isEmpty {
                    obj["additionalReminders"] = encodeAdditionalReminders(normalized.additional)
                } else {
                    obj.removeValue(forKey: "additionalReminders")
                }
            } else {
                obj.removeValue(forKey: "isReminderOn")
                obj.removeValue(forKey: "reminderDateTime")
                obj.removeValue(forKey: "additionalReminders")
            }
        case .unchanged:
            switch reminderDateTime {
            case .set(let nextReminder):
                if let nextReminder {
                    obj["reminderDateTime"] = encodeDateTime(nextReminder)
                } else {
                    obj.removeValue(forKey: "reminderDateTime")
                }
            case .unchanged:
                break
            }

            switch additionalReminders {
            case .set(let nextAdditional):
                if !nextAdditional.isEmpty {
                    obj["additionalReminders"] = encodeAdditionalReminders(nextAdditional)
                } else {
                    obj.removeValue(forKey: "additionalReminders")
                }
            case .unchanged:
                break
            }

            switch isReminderOn {
            case .set(let enabled):
                if enabled {
                    obj["isReminderOn"] = true
                } else {
                    obj.removeValue(forKey: "isReminderOn")
                    obj.removeValue(forKey: "reminderDateTime")
                    obj.removeValue(forKey: "additionalReminders")
                }
            case .unchanged:
                break
            }
        }

        switch recurrence {
        case .set(let nextRecurrence):
            if let nextRecurrence, let recObj = jsonObject(from: nextRecurrence.rawJson) {
                obj["recurrence"] = recObj
            } else {
                obj.removeValue(forKey: "recurrence")
            }
        case .unchanged:
            break
        }

        switch myDayDate {
        case .set(let nextMyDay):
            if let nextMyDay = nextMyDay?.trimmingCharacters(in: .whitespacesAndNewlines), !nextMyDay.isEmpty {
                obj["myDayDate"] = nextMyDay
            } else {
                obj.removeValue(forKey: "myDayDate")
            }
        case .unchanged:
            break
        }

        switch tags {
        case .set(let nextTags):
            let normalized = TodoTagHelper.readTaskTags(nextTags)
            if normalized.isEmpty {
                obj.removeValue(forKey: "tags")
            } else {
                obj["tags"] = normalized
            }
        case .unchanged:
            if obj["tags"] == nil, let legacyRaw = obj["categories"] as? [Any] {
                let normalized = TodoTagHelper.readTaskTags(legacyRaw.compactMap { $0 as? String })
                if !normalized.isEmpty {
                    obj["tags"] = normalized
                }
            }
        }
        obj.removeValue(forKey: "categories")

        switch checklistItems {
        case .set(let items):
            let outArr = encodeChecklistArray(items, existingRawChecklist: obj["checklistItems"] as? [Any])
            if outArr.isEmpty {
                obj.removeValue(forKey: "checklistItems")
            } else {
                obj["checklistItems"] = outArr
            }
        case .unchanged:
            break
        }

        switch sortOrder {
        case .set(let nextSortOrder):
            if let nextSortOrder, nextSortOrder.isFinite {
                obj["sortOrder"] = nextSortOrder
            } else {
                obj.removeValue(forKey: "sortOrder")
            }
        case .unchanged:
            break
        }

        return jsonString(from: obj) ?? existingRawJson
    }

    private static func encodeChecklistArray(
        _ items: [TodoChecklistItem],
        existingRawChecklist: [Any]?
    ) -> [Any] {
        var existingById: [String: [String: Any]] = [:]
        var preservedHidden: [Any] = []
        if let existingRawChecklist {
            for el in existingRawChecklist {
                guard let elDict = el as? [String: Any] else {
                    if !(el is NSNull) {
                        preservedHidden.append(el)
                    }
                    continue
                }
                let existingName = (elDict["displayName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if existingName.isEmpty {
                    preservedHidden.append(elDict)
                    continue
                }
                if let existingId = (elDict["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !existingId.isEmpty,
                   existingById[existingId] == nil
                {
                    existingById[existingId] = elDict
                }
            }
        }

        var outArr: [Any] = []
        for item in items {
            let name = item.displayName.trimmingCharacters(in: .whitespacesAndNewlines)
            if name.isEmpty { continue }
            let exactId = item.id?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
            var itemObj: [String: Any] = if let raw = item.rawJson, let parsed = jsonObject(from: raw) {
                parsed
            } else if let exactId, let existing = existingById[exactId] {
                existing
            } else {
                [:]
            }
            if let exactId {
                itemObj["id"] = exactId
            }
            itemObj["displayName"] = name
            itemObj["isChecked"] = item.isChecked
            outArr.append(itemObj)
        }
        outArr.append(contentsOf: preservedHidden)
        return outArr
    }

    static func extractPlainTextNote(_ body: TodoBody?) -> String {
        guard let body else { return "" }
        let trimmed = body.content.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return "" }
        if body.contentType.caseInsensitiveCompare("html") != .orderedSame {
            return trimmed
        }
        var text = body.content
        text = text.replacingOccurrences(of: #"<br\s*/?>"#, with: "\n", options: [.regularExpression, .caseInsensitive])
        text = text.replacingOccurrences(of: #"</(?:p|div|li|h[1-6]|tr|blockquote)>"#, with: "\n", options: [.regularExpression, .caseInsensitive])
        text = text.replacingOccurrences(of: #"<[^>]+>"#, with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: "\r\n", with: "\n")
        text = text.replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func laterTimestamp(_ first: String, _ second: String) -> String {
        guard let a = CompletedCleanupTimestampHelper.parseIsoTimestamp(first) else { return second }
        guard let b = CompletedCleanupTimestampHelper.parseIsoTimestamp(second) else { return first }
        return a > b ? first : second
    }

    // Compare the raw nested values so encoder key order and generated UI IDs
    // cannot turn a list move into a new activity while offline.
    static func nextActivityAt(previous: TodoRecord?, valueJson: String?, now: String) -> String? {
        guard let previous, previous.kind == .task, let raw = previous.valueJson,
              let valueJson, let before = jsonObject(from: raw), let after = jsonObject(from: valueJson)
        else { return nil }

        func activity(_ value: [String: Any]) -> NSArray {
            let body = value["body"] as? [String: Any]
            return [
                value["title"] as? String ?? "", value["status"] as? String ?? "",
                value["importance"] as? String ?? "normal", body?["contentType"] as? String ?? "text",
                body?["content"] as? String ?? value["body"] as? String ?? "",
                value["checklistItems"] as? [Any] ?? [], value["linkedResources"] as? [Any] ?? [],
                value["attachments"] as? [Any] ?? [],
            ] as NSArray
        }
        return activity(before) == activity(after) ? (previous.lastActivityAt ?? previous.updatedAt) : now
    }

    static func parseRecord(from obj: [String: Any]) -> TodoRecord? {
        guard let rawId = obj["id"] as? String,
              let kindRaw = obj["kind"] as? String,
              let kind = TodoRecordKind.fromWire(kindRaw),
              let version = (obj["version"] as? NSNumber)?.intValue,
              let updatedAt = obj["updatedAt"] as? String
        else {
            return nil
        }
        let valueJson: String?
        let rawValue = obj["value"]
        if rawValue == nil || rawValue is NSNull {
            valueJson = nil
        } else if let valueDict = rawValue as? [String: Any] {
            valueJson = jsonString(from: valueDict)
        } else if let str = rawValue as? String {
            valueJson = str
        } else {
            valueJson = nil
        }
        let createdAt: String?
        if let rawCreated = obj["createdAt"], !(rawCreated is NSNull), let str = rawCreated as? String {
            createdAt = str
        } else {
            createdAt = nil
        }
        let deletedAt: String?
        if let rawDeleted = obj["deletedAt"], !(rawDeleted is NSNull), let str = rawDeleted as? String {
            deletedAt = str
        } else {
            deletedAt = nil
        }
        return TodoRecord(
            id: rawId.lowercased(),
            kind: kind,
            version: version,
            valueJson: valueJson,
            createdAt: createdAt,
            updatedAt: updatedAt,
            deletedAt: deletedAt,
            lastActivityAt: obj["lastActivityAt"] as? String
        )
    }

    static func recordToJsonObject(_ record: TodoRecord) -> [String: Any] {
        var obj: [String: Any] = [
            "id": record.id,
            "kind": record.kind.rawValue,
            "version": record.version,
            "updatedAt": record.updatedAt,
            "createdAt": record.createdAt ?? NSNull(),
        ]
        if let lastActivityAt = record.lastActivityAt {
            obj["lastActivityAt"] = lastActivityAt
        }
        if let valueJson = record.valueJson, var parsed = jsonObject(from: valueJson) {
            if record.kind == .task, parsed["categories"] != nil {
                if parsed["tags"] == nil, let legacyArr = parsed["categories"] as? [Any] {
                    let normalized = TodoTagHelper.readTaskTags(legacyArr.compactMap { $0 as? String })
                    if !normalized.isEmpty {
                        parsed["tags"] = normalized
                    }
                }
                parsed.removeValue(forKey: "categories")
            }
            obj["value"] = parsed
        } else {
            obj["value"] = NSNull()
        }
        if let deletedAt = record.deletedAt {
            obj["deletedAt"] = deletedAt
        } else {
            obj["deletedAt"] = NSNull()
        }
        return obj
    }

    private static func parseSortOrder(_ raw: Any?) -> Double? {
        guard let num = raw as? NSNumber else { return nil }
        if CFGetTypeID(num) == CFBooleanGetTypeID() { return nil }
        let value = num.doubleValue
        return value.isFinite ? value : nil
    }

    private static func parseDateTime(_ dict: [String: Any]?) -> TodoDateTime? {
        guard let dict,
              let dt = (dict["dateTime"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
        else {
            return nil
        }
        let tz = (dict["timeZone"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
        return TodoDateTime(dateTime: dt, timeZone: tz)
    }

    private static func parseBody(_ raw: Any?) -> TodoBody? {
        if let dict = raw as? [String: Any] {
            let content = (dict["content"] as? String) ?? ""
            let contentType = (dict["contentType"] as? String) ?? "text"
            return TodoBody(content: content, contentType: contentType)
        }
        if let str = raw as? String {
            let type = (str.contains("<") && str.contains(">")) ? "html" : "text"
            return TodoBody(content: str, contentType: type)
        }
        return nil
    }

    private static func parseRecurrence(_ dict: [String: Any]?) -> TodoRecurrence? {
        guard let dict,
              let patternDict = dict["pattern"] as? [String: Any],
              let type = (patternDict["type"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty,
              let rawJson = jsonString(from: dict)
        else {
            return nil
        }
        let interval = min(10_000, max(1, (patternDict["interval"] as? NSNumber)?.intValue ?? 1))
        let days = (patternDict["daysOfWeek"] as? [Any])?.compactMap {
            ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
        } ?? []
        let dayOfMonth = (patternDict["dayOfMonth"] as? NSNumber)?.intValue
        let month = (patternDict["month"] as? NSNumber)?.intValue
        let index = (patternDict["index"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
        let firstDayOfWeek = (patternDict["firstDayOfWeek"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
        let pattern = TodoRecurrencePattern(
            type: type,
            interval: interval,
            daysOfWeek: days,
            dayOfMonth: dayOfMonth,
            month: month,
            index: index,
            firstDayOfWeek: firstDayOfWeek
        )

        var range: TodoRecurrenceRange?
        if let rangeDict = dict["range"] as? [String: Any],
           let rangeType = (rangeDict["type"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
        {
            range = TodoRecurrenceRange(
                type: rangeType,
                startDate: (rangeDict["startDate"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty,
                endDate: (rangeDict["endDate"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty,
                numberOfOccurrences: (rangeDict["numberOfOccurrences"] as? NSNumber)?.intValue
            )
        }

        return TodoRecurrence(pattern: pattern, range: range, rawJson: rawJson)
    }

    private static func parseAdditionalReminders(_ arr: [Any]?) -> [TodoReminderEntry] {
        guard let arr, !arr.isEmpty else { return [] }
        var seenIds = Set<String>()
        var result: [TodoReminderEntry] = []
        for el in arr {
            guard let dict = el as? [String: Any],
                  let rawId = (dict["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawId.isEmpty,
                  rawId.lowercased() != TodoReminderEntry.primaryId,
                  !seenIds.contains(rawId),
                  let dt = (dict["dateTime"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !dt.isEmpty
            else {
                continue
            }
            seenIds.insert(rawId)
            let tz = (dict["timeZone"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
            result.append(TodoReminderEntry(id: rawId, dateTime: dt, timeZone: tz))
            if result.count >= TodoReminderEntry.maxPerTask - 1 {
                break
            }
        }
        return result
    }

    private static func encodeAdditionalReminders(_ entries: [TodoReminderEntry]) -> [[String: Any]] {
        entries.map { entry in
            var dict: [String: Any] = [
                "id": entry.id,
                "dateTime": entry.dateTime,
            ]
            if let tz = entry.timeZone?.trimmingCharacters(in: .whitespacesAndNewlines), !tz.isEmpty {
                dict["timeZone"] = tz
            }
            return dict
        }
    }

    private static func parseChecklistItems(_ arr: [Any]?) -> [TodoChecklistItem] {
        guard let arr, !arr.isEmpty else { return [] }
        return arr.compactMap { el in
            guard let dict = el as? [String: Any] else { return nil }
            let displayName = (dict["displayName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if displayName.isEmpty { return nil }
            let id = (dict["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
            let isChecked = (dict["isChecked"] as? Bool) ?? ((dict["isChecked"] as? NSNumber)?.boolValue ?? false)
            let hasExtraFields = dict.keys.contains { $0 != "id" && $0 != "displayName" && $0 != "isChecked" }
            return TodoChecklistItem(
                id: id,
                displayName: displayName,
                isChecked: isChecked,
                rawJson: hasExtraFields ? jsonString(from: dict) : nil
            )
        }
    }

    private static func parseLinkedResources(_ arr: [Any]?) -> [TodoLinkedResource] {
        guard let arr, !arr.isEmpty else { return [] }
        return arr.compactMap { el in
            guard let dict = el as? [String: Any] else { return nil }
            return TodoLinkedResource(
                id: (dict["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty,
                webUrl: (dict["webUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty,
                applicationName: (dict["applicationName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty,
                displayName: (dict["displayName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty,
                externalId: (dict["externalId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
            )
        }
    }

    static func parseAttachments(_ arr: [Any]?) -> [TodoCloudAttachment] {
        guard let arr, !arr.isEmpty else { return [] }
        return arr.compactMap { el in
            guard let dict = el as? [String: Any],
                  let id = (dict["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty,
                  let name = (dict["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty,
                  let contentType = (dict["contentType"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty,
                  let sha256 = (dict["sha256"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty,
                  let size = (dict["size"] as? NSNumber)?.int64Value
            else {
                return nil
            }
            return TodoCloudAttachment(
                id: id,
                name: name,
                contentType: contentType,
                size: size,
                sha256: sha256,
                width: (dict["width"] as? NSNumber)?.intValue,
                height: (dict["height"] as? NSNumber)?.intValue,
                createdAt: (dict["createdAt"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
            )
        }
    }

    private static func encodeDueDate(_ dateKey: String) -> [String: Any] {
        [
            "dateTime": "\(dateKey)T00:00:00.0000000",
            "timeZone": "UTC",
        ]
    }

    private static func encodeDateTime(_ dt: TodoDateTime) -> [String: Any] {
        var dict: [String: Any] = ["dateTime": dt.dateTime]
        if let tz = dt.timeZone, !tz.isEmpty {
            dict["timeZone"] = tz
        }
        return dict
    }

    private static func encodeTextBody(_ content: String) -> [String: Any] {
        [
            "content": content,
            "contentType": "text",
        ]
    }

    private static func encodeLinkedResource(_ resource: TodoLinkedResource) -> [String: Any]? {
        guard let url = resource.safeHttpsURL else { return nil }
        var dict: [String: Any] = ["webUrl": url.absoluteString]
        if let id = resource.id { dict["id"] = id }
        if let appName = resource.applicationName { dict["applicationName"] = appName }
        if let displayName = resource.displayName { dict["displayName"] = displayName }
        if let externalId = resource.externalId { dict["externalId"] = externalId }
        return dict
    }
}

extension String {
    nonisolated var nonEmpty: String? {
        isEmpty ? nil : self
    }
}
