import Foundation

nonisolated enum WorkspaceRoute: Hashable, Sendable {
    case personal(TodoFilter)
    case shared(String)

    var storageKey: String {
        switch self {
        case .personal(let filter): return filter.storageKey
        case .shared(let listId): return "shared:\(listId)"
        }
    }
}

nonisolated enum CreateSharedOrigin: Equatable, Sendable {
    case new
    case quickCopy
}

nonisolated struct CreateSharedListRequest: Identifiable, Equatable, Sendable {
    let id = UUID()
    let sourceListId: String?
    let origin: CreateSharedOrigin
    let uid: String
    let sessionId: String?
}

nonisolated enum SharedListRole: String, Codable, Hashable, Sendable {
    case owner
    case editor
}

nonisolated struct SharedMemberPreview: Codable, Equatable, Hashable, Sendable, Identifiable {
    var uid: String
    var displayName: String?
    var avatarUrl: String?
    var role: SharedListRole
    var isAdmin: Bool?

    var id: String { uid }

    init(
        uid: String,
        displayName: String?,
        avatarUrl: String? = nil,
        role: SharedListRole
    ) {
        self.uid = uid
        self.displayName = displayName
        self.avatarUrl = avatarUrl
        self.role = role
    }
}

nonisolated struct SharedListSummary: Codable, Equatable, Hashable, Sendable, Identifiable {
    var id: String
    var title: String
    var ownerUid: String
    var role: SharedListRole
    var isAdmin: Bool?
    var membershipInstanceId: String
    var listRevision: String
    var allowCollaboratorDelete: Bool
    var groupTags: [String]
    var activeTaskCount: Int
    var completedTaskCount: Int
    var memberCount: Int
    var membersPreview: [SharedMemberPreview]
    var updatedAt: String

    init(
        id: String,
        title: String,
        ownerUid: String,
        role: SharedListRole,
        membershipInstanceId: String,
        listRevision: String,
        allowCollaboratorDelete: Bool = false,
        groupTags: [String] = [],
        activeTaskCount: Int,
        completedTaskCount: Int,
        memberCount: Int,
        membersPreview: [SharedMemberPreview],
        updatedAt: String
    ) {
        self.id = id
        self.title = title
        self.ownerUid = ownerUid
        self.role = role
        self.membershipInstanceId = membershipInstanceId
        self.listRevision = listRevision
        self.allowCollaboratorDelete = allowCollaboratorDelete
        self.groupTags = groupTags
        self.activeTaskCount = activeTaskCount
        self.completedTaskCount = completedTaskCount
        self.memberCount = memberCount
        self.membersPreview = membersPreview
        self.updatedAt = updatedAt
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        title = try container.decode(String.self, forKey: .title)
        ownerUid = try container.decode(String.self, forKey: .ownerUid)
        role = try container.decode(SharedListRole.self, forKey: .role)
        isAdmin = try container.decodeIfPresent(Bool.self, forKey: .isAdmin)
        membershipInstanceId = try container.decode(String.self, forKey: .membershipInstanceId)
        listRevision = try container.decode(String.self, forKey: .listRevision)
        allowCollaboratorDelete = try container.decodeIfPresent(Bool.self, forKey: .allowCollaboratorDelete) ?? false
        groupTags = try container.decodeIfPresent([String].self, forKey: .groupTags) ?? []
        activeTaskCount = try container.decode(Int.self, forKey: .activeTaskCount)
        completedTaskCount = try container.decode(Int.self, forKey: .completedTaskCount)
        memberCount = try container.decode(Int.self, forKey: .memberCount)
        membersPreview = try container.decode([SharedMemberPreview].self, forKey: .membersPreview)
        updatedAt = try container.decode(String.self, forKey: .updatedAt)
    }
}

nonisolated struct SharedListMember: Codable, Equatable, Hashable, Sendable, Identifiable {
    var uid: String
    var displayName: String?
    var avatarUrl: String?
    var role: SharedListRole?
    var isAdmin: Bool?
    var active: Bool
    var joinedAt: String?

    var id: String { uid }

    init(
        uid: String,
        displayName: String?,
        avatarUrl: String? = nil,
        role: SharedListRole?,
        active: Bool,
        joinedAt: String?
    ) {
        self.uid = uid
        self.displayName = displayName
        self.avatarUrl = avatarUrl
        self.role = role
        self.active = active
        self.joinedAt = joinedAt
    }
}

nonisolated struct SharedProfileSyncResult: Codable, Equatable, Sendable {
    var displayName: String
    var avatarUrl: String?
}

nonisolated struct SharedRenameTagResult: Codable, Equatable, Sendable {
    var list: SharedListSummary
    var fromTag: String
    var toTag: String
    var updatedTaskCount: Int
}

nonisolated struct SharedListHeader: Codable, Equatable, Hashable, Sendable, Identifiable {
    var id: String
    var title: String
    var ownerUid: String
    var role: SharedListRole
    var isAdmin: Bool?
    var membershipInstanceId: String
    var listRevision: String
    var allowCollaboratorDelete: Bool
    var groupTags: [String]
    var updatedAt: String

    init(
        id: String,
        title: String,
        ownerUid: String,
        role: SharedListRole,
        membershipInstanceId: String,
        listRevision: String,
        allowCollaboratorDelete: Bool = false,
        groupTags: [String] = [],
        updatedAt: String
    ) {
        self.id = id
        self.title = title
        self.ownerUid = ownerUid
        self.role = role
        self.membershipInstanceId = membershipInstanceId
        self.listRevision = listRevision
        self.allowCollaboratorDelete = allowCollaboratorDelete
        self.groupTags = groupTags
        self.updatedAt = updatedAt
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        title = try container.decode(String.self, forKey: .title)
        ownerUid = try container.decode(String.self, forKey: .ownerUid)
        role = try container.decode(SharedListRole.self, forKey: .role)
        isAdmin = try container.decodeIfPresent(Bool.self, forKey: .isAdmin)
        membershipInstanceId = try container.decode(String.self, forKey: .membershipInstanceId)
        listRevision = try container.decode(String.self, forKey: .listRevision)
        allowCollaboratorDelete = try container.decodeIfPresent(Bool.self, forKey: .allowCollaboratorDelete) ?? false
        groupTags = try container.decodeIfPresent([String].self, forKey: .groupTags) ?? []
        updatedAt = try container.decode(String.self, forKey: .updatedAt)
    }

    func canDeleteTask(_ task: SharedTaskRecord, currentUid: String?) -> Bool {
        if role == .owner || isAdmin == true || allowCollaboratorDelete {
            return true
        }
        guard let currentUid, !currentUid.isEmpty else { return false }
        return task.createdByUid == currentUid
    }
}

nonisolated struct SharedTaskBody: Codable, Equatable, Hashable, Sendable {
    var content: String
    var contentType: String = "text"
}

nonisolated struct SharedTaskDueDate: Codable, Equatable, Hashable, Sendable {
    var dateTime: String
    var timeZone: String?
}

nonisolated struct SharedChecklistItem: Codable, Equatable, Hashable, Sendable, Identifiable {
    var id: String
    var displayName: String
    var isChecked: Bool
}

nonisolated struct SharedLinkedResource: Codable, Equatable, Hashable, Sendable, Identifiable {
    var id: String?
    var webUrl: String
    var displayName: String?

    var identity: String {
        if let id, !id.isEmpty { return id }
        return "\(webUrl)::\(displayName ?? "")"
    }

    var safeHttpURL: URL? {
        SharedInviteTokenParser.safeHttpURL(webUrl)
    }
}

extension SharedLinkedResource {
    var stableListId: String { identity }
}

nonisolated struct SharedTaskValue: Codable, Equatable, Hashable, Sendable {
    var title: String
    var status: String
    var importance: String?
    var body: SharedTaskBody?
    var dueDateTime: SharedTaskDueDate?
    var checklistItems: [SharedChecklistItem]?
    var linkedResources: [SharedLinkedResource]?
    var assigneeUid: String?
    var tags: [String]? = nil

    private enum CodingKeys: String, CodingKey {
        case title
        case status
        case importance
        case body
        case dueDateTime
        case checklistItems
        case linkedResources
        case assigneeUid
        case tags
    }

    private enum LegacyCodingKeys: String, CodingKey {
        case categories
    }

    init(
        title: String,
        status: String,
        importance: String? = nil,
        body: SharedTaskBody? = nil,
        dueDateTime: SharedTaskDueDate? = nil,
        checklistItems: [SharedChecklistItem]? = nil,
        linkedResources: [SharedLinkedResource]? = nil,
        assigneeUid: String? = nil,
        tags: [String]? = nil
    ) {
        self.title = title
        self.status = status
        self.importance = importance
        self.body = body
        self.dueDateTime = dueDateTime
        self.checklistItems = checklistItems
        self.linkedResources = linkedResources
        self.assigneeUid = assigneeUid
        self.tags = tags
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        title = try container.decode(String.self, forKey: .title)
        status = try container.decode(String.self, forKey: .status)
        importance = try container.decodeIfPresent(String.self, forKey: .importance)
        body = try container.decodeIfPresent(SharedTaskBody.self, forKey: .body)
        dueDateTime = try container.decodeIfPresent(SharedTaskDueDate.self, forKey: .dueDateTime)
        checklistItems = try container.decodeIfPresent([SharedChecklistItem].self, forKey: .checklistItems)
        linkedResources = try container.decodeIfPresent([SharedLinkedResource].self, forKey: .linkedResources)
        assigneeUid = try container.decodeIfPresent(String.self, forKey: .assigneeUid)
        if let decodedTags = try container.decodeIfPresent([String].self, forKey: .tags) {
            tags = decodedTags
        } else {
            let legacyContainer = try decoder.container(keyedBy: LegacyCodingKeys.self)
            tags = try legacyContainer.decodeIfPresent([String].self, forKey: .categories)
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(title, forKey: .title)
        try container.encode(status, forKey: .status)
        try container.encodeIfPresent(importance, forKey: .importance)
        try container.encodeIfPresent(body, forKey: .body)
        try container.encodeIfPresent(dueDateTime, forKey: .dueDateTime)
        try container.encodeIfPresent(checklistItems, forKey: .checklistItems)
        try container.encodeIfPresent(linkedResources, forKey: .linkedResources)
        try container.encodeIfPresent(assigneeUid, forKey: .assigneeUid)
        try container.encodeIfPresent(tags, forKey: .tags)
    }

    var todoStatus: TodoStatus { TodoStatus.fromWire(status) }
    var isCompleted: Bool { status == "completed" }
    var isImportant: Bool { importance == "high" }

    var dueDateKey: String? {
        guard let raw = dueDateTime?.dateTime, raw.count >= 10 else { return nil }
        let prefix = String(raw.prefix(10))
        let chars = Array(prefix)
        guard chars.count == 10, chars[4] == "-", chars[7] == "-" else { return nil }
        return prefix
    }

    var safeLinkedResources: [SharedLinkedResource] {
        (linkedResources ?? []).filter { $0.safeHttpURL != nil }
    }
}

nonisolated struct SharedTaskRecord: Codable, Equatable, Hashable, Sendable, Identifiable {
    var id: String
    var version: Int
    var value: SharedTaskValue?
    var createdByUid: String
    var updatedByUid: String
    var completedByUid: String?
    var completedAt: String?
    var createdAt: String
    var updatedAt: String
    var deletedAt: String?
    var lastActivityAt: String? = nil
}

nonisolated extension SharedTaskRecord: TodoSortableTask {
    var taskImportant: Bool { value?.isImportant == true }
    var taskDue: String? { value?.dueDateKey }
    var taskOrder: Double? { nil }
    var sortCreatedAt: String? { createdAt }
}

nonisolated struct SharedListSnapshot: Codable, Equatable, Sendable {
    var list: SharedListHeader
    var members: [SharedListMember]
    var tasks: [SharedTaskRecord]
}

nonisolated enum SharedSnapshotFetchResult: Sendable {
    case notModified(etag: String?)
    case updated(snapshot: SharedListSnapshot, etag: String?)
}

nonisolated struct SharedInviteSummary: Codable, Equatable, Hashable, Sendable, Identifiable {
    var id: String
    var expiresAt: String
    var maxUses: Int
    var useCount: Int
    var createdAt: String
}

nonisolated struct CreatedSharedInvite: Codable, Equatable, Sendable {
    var invite: SharedInviteSummary
    var token: String
}

nonisolated struct SharedInvitePreview: Codable, Equatable, Sendable {
    var listId: String
    var listTitle: String
    var ownerDisplayName: String?
    var ownerAvatarUrl: String?
    var memberCount: Int
    var maxMembers: Int
    var alreadyMember: Bool
    var expiresAt: String

    init(
        listId: String,
        listTitle: String,
        ownerDisplayName: String?,
        ownerAvatarUrl: String? = nil,
        memberCount: Int,
        maxMembers: Int,
        alreadyMember: Bool,
        expiresAt: String
    ) {
        self.listId = listId
        self.listTitle = listTitle
        self.ownerDisplayName = ownerDisplayName
        self.ownerAvatarUrl = ownerAvatarUrl
        self.memberCount = memberCount
        self.maxMembers = maxMembers
        self.alreadyMember = alreadyMember
        self.expiresAt = expiresAt
    }
}

nonisolated struct JoinSharedInviteResult: Codable, Equatable, Sendable {
    var status: String
    var list: SharedListSummary
}

nonisolated struct SharedMutationOutcome: Codable, Equatable, Sendable {
    var task: SharedTaskRecord?
    var listRevision: String
}

nonisolated struct SharedConflictState: Equatable, Sendable {
    var listId: String
    var taskId: String
    var code: String
    var message: String
    var serverTask: SharedTaskRecord?
}

nonisolated struct SharedProjectedTask: Equatable, Sendable {
    var taskId: String
    var mutationId: String
    var value: SharedTaskValue
}

nonisolated struct SharedCopyProjectionResult: Equatable, Sendable {
    var included: [SharedProjectedTask]
    var skippedTitles: [String]
    var truncatedTaskCount: Int = 0
    var droppedRecurrenceCount: Int
    var droppedMyDayCount: Int
    var droppedHtmlBodyCount: Int
    var droppedInvalidLinkCount: Int
    var truncatedLinkCount: Int = 0
    var truncatedChecklistCount: Int
    var tagsTrimmedCount: Int = 0
    var truncatedBodyCount: Int = 0
    var droppedAttachmentsCount: Int = 0

    var downgradeSummaryLines: [String] {
        var lines: [String] = []
        if truncatedTaskCount > 0 {
            lines.append("超出单次 \(SharedCopyProjection.maxCopyTasks) 项复制上限，剩余 \(truncatedTaskCount) 项未纳入本次复制")
        }
        if droppedAttachmentsCount > 0 {
            lines.append("\(droppedAttachmentsCount) 项任务的私有图片附件不会带入共享清单")
        }
        if droppedRecurrenceCount > 0 {
            lines.append("\(droppedRecurrenceCount) 项任务的重复规则与本地提醒不会带入共享清单")
        }
        if droppedMyDayCount > 0 {
            lines.append("\(droppedMyDayCount) 项任务的「我的一天」标记不会带入")
        }
        if droppedHtmlBodyCount > 0 {
            lines.append("\(droppedHtmlBodyCount) 项任务的 HTML 备注已转为纯文本")
        }
        if truncatedBodyCount > 0 {
            lines.append("\(truncatedBodyCount) 项任务的备注超过 20,000 个字符，已自动截断")
        }
        if droppedInvalidLinkCount > 0 {
            lines.append("\(droppedInvalidLinkCount) 个非 HTTP(S) 链接或不支持的资源已过滤")
        }
        if truncatedLinkCount > 0 {
            lines.append("\(truncatedLinkCount) 个超出单任务 \(SharedCopyProjection.maxLinkedResources) 条上限的链接未带入")
        }
        if truncatedChecklistCount > 0 {
            lines.append("\(truncatedChecklistCount) 项任务的超长或超出 \(SharedCopyProjection.maxChecklistItems) 条上限的子步骤已裁剪")
        }
        if tagsTrimmedCount > 0 {
            lines.append("\(tagsTrimmedCount) 条待办的超限标签已按共享规范裁剪或略过")
        }
        if !skippedTitles.isEmpty {
            lines.append("\(skippedTitles.count) 项任务超过 32 KB 单条体积限制，未纳入复制")
        }
        return lines
    }
}

nonisolated enum SharedInviteTokenParser {
    private static let rawTokenRegex = try? NSRegularExpression(pattern: "^[A-Za-z0-9_-]{16,}$")

    static func extractToken(from rawInput: String) -> String? {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        if isRawToken(trimmed) {
            return trimmed
        }

        if trimmed.hasPrefix("#") {
            return extractTokenFromFragment(trimmed)
        }

        if trimmed.hasPrefix("/join#") || trimmed.hasPrefix("/join/#"),
           let hashIdx = trimmed.firstIndex(of: "#")
        {
            return extractTokenFromFragment(String(trimmed[hashIdx...]))
        }

        if trimmed.contains("://"), let url = URL(string: trimmed) {
            return extractToken(fromURL: url, allowedWebOrigin: nil)
        }

        return nil
    }

    static func extractToken(fromURL url: URL, allowedWebOrigin: String? = TodoConfig.webOrigin) -> String? {
        guard let fragment = url.fragment, !fragment.isEmpty else { return nil }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "http" || scheme == "https" {
            let path = url.path
            guard path == "/join" || path == "/join/" else { return nil }
            if let allowedWebOrigin, let allowedUrl = URL(string: allowedWebOrigin) {
                guard scheme == allowedUrl.scheme?.lowercased(),
                      url.host?.lowercased() == allowedUrl.host?.lowercased(),
                      url.port == allowedUrl.port
                else {
                    return nil
                }
            }
        }
        return extractTokenFromFragment(fragment)
    }

    static func buildInviteShareURL(token: String, webOrigin: String = TodoConfig.webOrigin) -> String {
        let base = webOrigin.hasSuffix("/") ? String(webOrigin.dropLast()) : webOrigin
        return "\(base)/join#token=\(token)"
    }

    static func safeHttpURL(_ raw: String?) -> URL? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty
        else {
            return nil
        }
        return components.url
    }

    private static func extractTokenFromFragment(_ fragment: String) -> String? {
        let cleaned = fragment.hasPrefix("#") ? String(fragment.dropFirst()) : fragment
        for pair in cleaned.split(separator: "&") {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard parts.count == 2 else { continue }
            let key = String(parts[0])
            guard key == "token" else { continue }
            let val = String(parts[1]).removingPercentEncoding ?? String(parts[1])
            let trimmed = val.trimmingCharacters(in: .whitespacesAndNewlines)
            if isRawToken(trimmed) {
                return trimmed
            }
        }
        return nil
    }

    private static func isRawToken(_ value: String) -> Bool {
        guard let regex = rawTokenRegex else { return false }
        let range = NSRange(value.startIndex..<value.endIndex, in: value)
        return regex.firstMatch(in: value, options: [], range: range) != nil
    }
}

nonisolated enum SharedCopyProjection {
    static let maxPayloadBytes = 32 * 1024
    static let maxCopyTasks = 50
    static let maxChecklistItems = 100
    static let maxLinkedResources = 20
    static let maxListTitleCodePoints = 200
    static let maxLinkDisplayNameCodePoints = 256
    static let maxBodyCodePoints = 20_000

    static func prefixCodePoints(_ raw: String, limit: Int) -> String {
        guard limit > 0 else { return "" }
        return String(raw.unicodeScalars.prefix(limit))
    }

    static func buildSharedCopyTitle(_ sourceTitle: String, suffix: String = "（共享）") -> String {
        let cleanSource = sanitizeControlFree(sourceTitle).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanSource.isEmpty else { return "" }
        let suffixCount = suffix.unicodeScalars.count
        let maxBaseCount = max(1, maxListTitleCodePoints - suffixCount)
        if cleanSource.unicodeScalars.count <= maxBaseCount {
            return "\(cleanSource)\(suffix)"
        }
        let base = prefixCodePoints(cleanSource, limit: maxBaseCount)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return "\(base)\(suffix)"
    }

    static func projectPersonalTasks(
        _ tasks: [TodoTaskItem],
        timeZoneIdentifier: String = TimeZone.current.identifier
    ) -> SharedCopyProjectionResult {
        let batch = Array(tasks.prefix(maxCopyTasks))
        let truncatedTaskCount = max(0, tasks.count - batch.count)
        var included: [SharedProjectedTask] = []
        var skippedTitles: [String] = []
        var droppedRecurrenceCount = 0
        var droppedMyDayCount = 0
        var droppedHtmlBodyCount = 0
        var droppedInvalidLinkCount = 0
        var truncatedLinkCount = 0
        var truncatedChecklistCount = 0
        var tagsTrimmedCount = 0
        var truncatedBodyCount = 0
        var droppedAttachmentsCount = 0

        for task in batch {
            let v = task.value
            if !v.attachments.isEmpty {
                droppedAttachmentsCount += 1
            }
            if v.recurrence != nil || v.isReminderOn || v.reminderDateTime != nil || !v.additionalReminders.isEmpty {
                droppedRecurrenceCount += 1
            }
            if v.myDayDate != nil {
                droppedMyDayCount += 1
            }

            let rawTitle = sanitizeControlFree(v.title).trimmingCharacters(in: .whitespacesAndNewlines)
            let safeTitle = rawTitle.isEmpty ? "未命名待办" : prefixCodePoints(rawTitle, limit: 512)
            let status = v.status.rawValue
            let importance: String = switch v.importance {
            case .low: "low"
            case .normal: "normal"
            case .high: "high"
            }

            var bodyValue: SharedTaskBody?
            if let body = v.body {
                let isHtml = body.contentType.caseInsensitiveCompare("html") == .orderedSame
                var plain = sanitizeControlFree(extractPlainText(body))
                if !plain.isEmpty {
                    if isHtml {
                        droppedHtmlBodyCount += 1
                    }
                    if plain.unicodeScalars.count > maxBodyCodePoints {
                        plain = prefixCodePoints(plain, limit: maxBodyCodePoints - 1) + "…"
                        truncatedBodyCount += 1
                    }
                    bodyValue = SharedTaskBody(content: plain, contentType: "text")
                }
            }

            var dueValue: SharedTaskDueDate?
            if let rawDue = v.dueDateTime {
                let cleanDateTime = sanitizeControlFree(rawDue.dateTime).trimmingCharacters(in: .whitespacesAndNewlines)
                if !cleanDateTime.isEmpty, cleanDateTime.count <= 64, TodoDateUtils.parseLocalDateTime(rawDue) != nil {
                    let cleanTz = rawDue.timeZone.map { sanitizeControlFree($0).trimmingCharacters(in: .whitespacesAndNewlines) }
                    let safeTz = (cleanTz?.isEmpty == false) ? prefixCodePoints(cleanTz!, limit: 100) : nil
                    dueValue = SharedTaskDueDate(dateTime: cleanDateTime, timeZone: safeTz)
                } else if let dueKey = v.dueDateKey {
                    dueValue = SharedTaskDueDate(dateTime: "\(dueKey)T00:00:00", timeZone: timeZoneIdentifier)
                }
            } else if let dueKey = v.dueDateKey {
                dueValue = SharedTaskDueDate(dateTime: "\(dueKey)T00:00:00", timeZone: timeZoneIdentifier)
            }

            var seenChecklistIds = Set<String>()
            var checklist: [SharedChecklistItem] = []
            var checklistWasTrimmed = false
            for item in v.checklistItems {
                let displayName = sanitizeControlFree(item.displayName).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !displayName.isEmpty else { continue }
                if checklist.count >= maxChecklistItems {
                    checklistWasTrimmed = true
                    break
                }
                var candidateId = sanitizeControlFree(item.id ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if candidateId.isEmpty || seenChecklistIds.contains(candidateId) {
                    candidateId = UUID().uuidString.lowercased()
                }
                seenChecklistIds.insert(candidateId)
                checklist.append(
                    SharedChecklistItem(
                        id: candidateId,
                        displayName: prefixCodePoints(displayName, limit: 512),
                        isChecked: item.isChecked
                    )
                )
            }

            var validLinks: [SharedLinkedResource] = []
            for link in v.linkedResources {
                guard let safeUrl = SharedInviteTokenParser.safeHttpURL(link.webUrl) else {
                    droppedInvalidLinkCount += 1
                    continue
                }
                if validLinks.count >= maxLinkedResources {
                    truncatedLinkCount += 1
                    continue
                }
                let rawName = sanitizeControlFree(link.displayName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                validLinks.append(
                    SharedLinkedResource(
                        id: link.id.map { sanitizeControlFree($0) },
                        webUrl: safeUrl.absoluteString,
                        displayName: rawName.isEmpty ? nil : prefixCodePoints(rawName, limit: maxLinkDisplayNameCodePoints)
                    )
                )
            }

            let rawTags = TodoTagHelper.readTaskTags(v.tags)
            let projectedTags = TodoTagHelper.normalize(
                rawTags,
                maxItems: TodoTagHelper.maxCount,
                maxCodePoints: TodoTagHelper.maxLength
            )
            var taskTagsTrimmed = rawTags != projectedTags

            var value = SharedTaskValue(
                title: safeTitle,
                status: status,
                importance: importance,
                body: bodyValue,
                dueDateTime: dueValue,
                checklistItems: checklist.isEmpty ? nil : checklist,
                linkedResources: validLinks.isEmpty ? nil : validLinks,
                assigneeUid: nil,
                tags: projectedTags.isEmpty ? nil : projectedTags
            )

            if let initialChecklist = value.checklistItems, !initialChecklist.isEmpty, exceedsPayloadLimit(value) {
                var trimmedChecklist = initialChecklist
                while !trimmedChecklist.isEmpty && exceedsPayloadLimit(value) {
                    trimmedChecklist.removeLast()
                    value.checklistItems = trimmedChecklist.isEmpty ? nil : trimmedChecklist
                }
                checklistWasTrimmed = true
            }
            if checklistWasTrimmed {
                truncatedChecklistCount += 1
            }

            if let currentTags = value.tags, !currentTags.isEmpty, exceedsPayloadLimit(value) {
                value.tags = nil
                taskTagsTrimmed = true
            }
            if taskTagsTrimmed {
                tagsTrimmedCount += 1
            }

            if exceedsPayloadLimit(value) {
                skippedTitles.append(safeTitle)
                continue
            }

            included.append(
                SharedProjectedTask(
                    taskId: UUID().uuidString.lowercased(),
                    mutationId: UUID().uuidString.lowercased(),
                    value: value
                )
            )
        }

        return SharedCopyProjectionResult(
            included: included,
            skippedTitles: skippedTitles,
            truncatedTaskCount: truncatedTaskCount,
            droppedRecurrenceCount: droppedRecurrenceCount,
            droppedMyDayCount: droppedMyDayCount,
            droppedHtmlBodyCount: droppedHtmlBodyCount,
            droppedInvalidLinkCount: droppedInvalidLinkCount,
            truncatedLinkCount: truncatedLinkCount,
            truncatedChecklistCount: truncatedChecklistCount,
            tagsTrimmedCount: tagsTrimmedCount,
            truncatedBodyCount: truncatedBodyCount,
            droppedAttachmentsCount: droppedAttachmentsCount
        )
    }

    static func exceedsPayloadLimit(_ value: SharedTaskValue) -> Bool {
        guard let utf8Bytes = encodedUTF8ByteCount(value) else { return true }
        if utf8Bytes > maxPayloadBytes { return true }
        return measurePgJsonbTextBytes(value) > maxPayloadBytes
    }

    static func encodedUTF8ByteCount(_ value: SharedTaskValue) -> Int? {
        guard let data = try? JSONEncoder().encode(value) else { return nil }
        return data.count
    }

    /// Mirrors PostgreSQL `jsonb::text` byte measurement so client preflight never disagrees
    /// with the server `octet_length(p_value::text) <= 32768` check.
    static func measurePgJsonbTextBytes(_ value: SharedTaskValue) -> Int {
        guard let data = try? JSONEncoder().encode(value),
              let jsonObj = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
        else {
            return Int.max
        }
        return pgJsonbFormattedString(jsonObj).utf8.count
    }

    private static func pgJsonbFormattedString(_ any: Any) -> String {
        if any is NSNull {
            return "null"
        }
        if let boolVal = any as? NSNumber, CFGetTypeID(boolVal) == CFBooleanGetTypeID() {
            return boolVal.boolValue ? "true" : "false"
        }
        if let numVal = any as? NSNumber {
            return numVal.stringValue
        }
        if let strVal = any as? String {
            return encodeJsonString(strVal)
        }
        if let arrVal = any as? [Any] {
            let parts = arrVal.map { pgJsonbFormattedString($0) }
            return "[\(parts.joined(separator: ", "))]"
        }
        if let dictVal = any as? [String: Any] {
            let sortedKeys = dictVal.keys.sorted { lhs, rhs in
                let lCount = lhs.utf8.count
                let rCount = rhs.utf8.count
                if lCount != rCount { return lCount < rCount }
                return lhs < rhs
            }
            let pairs = sortedKeys.compactMap { key -> String? in
                guard let val = dictVal[key] else { return nil }
                return "\(encodeJsonString(key)): \(pgJsonbFormattedString(val))"
            }
            return "{\(pairs.joined(separator: ", "))}"
        }
        return "null"
    }

    private static func encodeJsonString(_ value: String) -> String {
        if let data = try? JSONSerialization.data(withJSONObject: [value]),
           let serialized = String(data: data, encoding: .utf8),
           serialized.count >= 2
        {
            return String(serialized.dropFirst().dropLast())
        }
        return "\"\""
    }

    private static func sanitizeControlFree(_ text: String) -> String {
        text.replacingOccurrences(of: "\u{0}", with: "")
    }

    private static func extractPlainText(_ body: TodoBody) -> String {
        let trimmed = body.content.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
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
}

nonisolated enum SharedPresentationFormatter {
    static func parseISODate(_ iso: String) -> Date? {
        let trimmed = iso.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let parsed = fractional.date(from: trimmed) {
            return parsed
        }

        let standard = ISO8601DateFormatter()
        standard.formatOptions = [.withInternetDateTime]
        return standard.date(from: trimmed)
    }

    static func formatExpiryShort(
        _ iso: String,
        now: Date = Date(),
        timeZone: TimeZone = .current
    ) -> String {
        guard let date = parseISODate(iso) else { return iso }
        let cal = TodoDateUtils.gregorianCalendar(timeZone: timeZone)
        let nowYear = cal.component(.year, from: now)
        let targetComps = cal.dateComponents([.year, .month, .day, .hour, .minute], from: date)
        let year = targetComps.year ?? nowYear
        let month = targetComps.month ?? 1
        let day = targetComps.day ?? 1
        let hour = targetComps.hour ?? 0
        let minute = targetComps.minute ?? 0
        if year == nowYear {
            return String(format: "%d月%d日 %02d:%02d", month, day, hour, minute)
        }
        return String(format: "%d年%d月%d日 %02d:%02d", year, month, day, hour, minute)
    }

    static func formatExpiryDetail(
        _ iso: String,
        now: Date = Date(),
        timeZone: TimeZone = .current
    ) -> String {
        guard let date = parseISODate(iso) else { return iso }
        let wholeSeconds = floor(date.timeIntervalSince(now))
        if wholeSeconds <= 0 {
            return "已过期"
        }
        if wholeSeconds < 3600 {
            return "即将过期（不足 1 小时）"
        }
        let shortDate = formatExpiryShort(iso, now: now, timeZone: timeZone)
        if wholeSeconds < 86400 {
            let hours = max(1, Int(ceil(wholeSeconds / 3600.0)))
            return "剩余 \(hours) 小时 · \(shortDate) 到期"
        }
        let days = max(1, Int(ceil(wholeSeconds / 86400.0)))
        return "剩余 \(days) 天 · \(shortDate) 到期"
    }

    static func compactInviteURL(_ url: String) -> String {
        var stripped = url.trimmingCharacters(in: .whitespacesAndNewlines)
        if stripped.hasPrefix("https://") {
            stripped = String(stripped.dropFirst("https://".count))
        } else if stripped.hasPrefix("http://") {
            stripped = String(stripped.dropFirst("http://".count))
        }
        guard let range = stripped.range(of: "#token=") else {
            return stripped
        }
        let prefixPart = String(stripped[..<range.upperBound])
        let tokenPart = String(stripped[range.upperBound...])
        guard tokenPart.count > 10 else {
            return stripped
        }
        return "\(prefixPart)\(tokenPart.prefix(4))…\(tokenPart.suffix(4))"
    }

    static func avatarInitial(displayName: String?, uid: String) -> String {
        let trimmedName = displayName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if let first = trimmedName.first {
            return String(first).uppercased()
        }
        let trimmedUid = uid.trimmingCharacters(in: .whitespacesAndNewlines)
        if let first = trimmedUid.first {
            return String(first).uppercased()
        }
        return "协"
    }

    static func avatarToneIndex(uid: String, displayName: String?) -> Int {
        let trimmedUid = uid.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedName = displayName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let seed: String
        if !trimmedUid.isEmpty {
            seed = trimmedUid
        } else if !trimmedName.isEmpty {
            seed = trimmedName
        } else {
            seed = "default"
        }
        var hash: UInt32 = 0
        for codeUnit in seed.utf16 {
            hash = hash &* 31 &+ UInt32(codeUnit)
        }
        return Int(hash % 6)
    }
}
