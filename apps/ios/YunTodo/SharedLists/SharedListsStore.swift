import Foundation
import Observation

struct RecoverableSharedDraft: Equatable, Sendable {
    let listId: String
    let taskId: String
    let membershipInstanceId: String
    let expectedVersion: Int
    let value: SharedTaskValue
    let originalStatus: String
    let didEditStatus: Bool
    let originalDueDateTime: SharedTaskDueDate?
    let didEditDueDate: Bool
    let isConflict: Bool
}

@MainActor
@Observable
final class SharedListsStore {
    private(set) var activeUid: String?
    private(set) var activeSessionId: String?
    private(set) var activeDisplayName: String?
    private(set) var activeAvatarUrl: String?

    private(set) var lists: [SharedListSummary] = []
    private(set) var snapshotsByListId: [String: SharedListSnapshot] = [:]
    private(set) var invitesByListId: [String: [SharedInviteSummary]] = [:]

    private(set) var isLoadingInventory: Bool = false
    private(set) var hasLoadedInventory: Bool = false
    private(set) var loadingSnapshotIds: Set<String> = []
    private(set) var loadingInviteIds: Set<String> = []
    private(set) var conflictState: SharedConflictState?
    private(set) var lastErrorMessage: String?
    private(set) var recoverableDrafts: [String: RecoverableSharedDraft] = [:]

    /// Incremented whenever the active session resets or a list is removed/membership changes.
    private(set) var removedListNotice: String?

    @ObservationIgnored var onTaskCompleted: () -> Void = {}
    private let apiClient: SharedListApiClientProtocol

    /// Separate `snapshotRevisionByListId` (ETag for `If-None-Match`) from `appliedMutationRevisionByListId`
    /// so single-task mutations never advance the conditional snapshot ETag.
    private var snapshotRevisionByListId: [String: String] = [:]
    private var appliedMutationRevisionByListId: [String: String] = [:]
    private var playedCompletionKeys: Set<String> = []
    private var listEpochByListId: [String: Int] = [:]
    private var inventoryRequestSeq: Int = 0
    private var snapshotRequestSeqByListId: [String: Int] = [:]
    private var sessionEpoch: Int = 0
    private var lastSyncedProfileKey: String?

    init(apiClient: SharedListApiClientProtocol) {
        self.apiClient = apiClient
    }

    func setSession(uid: String?, sessionId: String?, displayName: String?, avatarUrl: String? = nil) {
        let normalizedUid = uid?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveUid = (normalizedUid?.isEmpty == false && normalizedUid != TodoConfig.localUid) ? normalizedUid : nil
        let normalizedAvatar = avatarUrl?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveAvatar = (normalizedAvatar?.isEmpty == false) ? normalizedAvatar : nil
        if effectiveUid == activeUid && sessionId == activeSessionId {
            activeDisplayName = displayName
            activeAvatarUrl = effectiveAvatar
            return
        }
        reset()
        sessionEpoch += 1
        activeUid = effectiveUid
        activeSessionId = sessionId
        activeDisplayName = displayName
        activeAvatarUrl = effectiveAvatar
    }

    func reset() {
        sessionEpoch += 1
        inventoryRequestSeq += 1
        activeUid = nil
        activeSessionId = nil
        activeDisplayName = nil
        activeAvatarUrl = nil
        lastSyncedProfileKey = nil
        lists = []
        snapshotsByListId = [:]
        invitesByListId = [:]
        isLoadingInventory = false
        hasLoadedInventory = false
        loadingSnapshotIds = []
        loadingInviteIds = []
        conflictState = nil
        lastErrorMessage = nil
        recoverableDrafts = [:]
        removedListNotice = nil
        snapshotRevisionByListId = [:]
        appliedMutationRevisionByListId = [:]
        playedCompletionKeys = []
        listEpochByListId = [:]
        snapshotRequestSeqByListId = [:]
    }

    func clearError() {
        lastErrorMessage = nil
    }

    func clearConflict() {
        conflictState = nil
    }

    func clearRemovedListNotice() {
        removedListNotice = nil
    }

    func recoverableDraft(listId: String, taskId: String) -> RecoverableSharedDraft? {
        let key = "\(listId)::\(taskId)"
        guard let entry = recoverableDrafts[key] else { return nil }
        guard !entry.membershipInstanceId.isEmpty,
              let currentMembership = currentMembershipInstanceId(for: listId),
              entry.membershipInstanceId == currentMembership
        else {
            recoverableDrafts.removeValue(forKey: key)
            return nil
        }
        return entry
    }

    func clearRecoverableDraft(listId: String, taskId: String) {
        recoverableDrafts.removeValue(forKey: "\(listId)::\(taskId)")
    }

    private func clearRecoverableDrafts(forListId listId: String) {
        let prefix = "\(listId)::"
        recoverableDrafts = recoverableDrafts.filter { !$0.key.hasPrefix(prefix) }
    }

    func reportBackgroundSaveFailure(
        listId: String,
        taskId: String,
        draft: SharedTaskValue,
        expectedVersion: Int,
        membershipInstanceId: String?,
        originalStatus: String,
        didEditStatus: Bool,
        originalDueDateTime: SharedTaskDueDate?,
        didEditDueDate: Bool,
        isConflict: Bool = false,
        message: String?,
        expectedUid: String?,
        expectedSessionId: String?
    ) {
        guard activeUid == expectedUid, activeSessionId == expectedSessionId else { return }
        guard let currentMembership = currentMembershipInstanceId(for: listId),
              !currentMembership.isEmpty
        else { return }
        let resolvedMembership = membershipInstanceId ?? currentMembership
        guard resolvedMembership == currentMembership else { return }
        recoverableDrafts["\(listId)::\(taskId)"] = RecoverableSharedDraft(
            listId: listId,
            taskId: taskId,
            membershipInstanceId: resolvedMembership,
            expectedVersion: expectedVersion,
            value: draft,
            originalStatus: originalStatus,
            didEditStatus: didEditStatus,
            originalDueDateTime: originalDueDateTime,
            didEditDueDate: didEditDueDate,
            isConflict: isConflict
        )
        if let message, !message.isEmpty {
            lastErrorMessage = message
        }
    }

    func syncProfileIfNeeded(displayName: String?, avatarUrl: String?) async {
        guard let uid = activeUid,
              let trimmed = displayName?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty
        else { return }
        let sessionId = activeSessionId
        let normalizedAvatar = avatarUrl?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveAvatar = (normalizedAvatar?.isEmpty == false) ? normalizedAvatar : nil
        let profileKey = "\(uid)|\(sessionId ?? "")|\(trimmed)|\(effectiveAvatar ?? "__null__")"
        if lastSyncedProfileKey == profileKey {
            return
        }
        let startEpoch = sessionEpoch
        guard (try? await apiClient.upsertProfile(
            displayName: trimmed,
            avatarUrl: effectiveAvatar,
            updateAvatar: true,
            expectedUid: uid,
            expectedSessionId: sessionId
        )) != nil else {
            return
        }
        if activeUid == uid && activeSessionId == sessionId && sessionEpoch == startEpoch {
            lastSyncedProfileKey = profileKey
        }
    }

    @discardableResult
    func refreshInventory() async -> [SharedListSummary] {
        guard let uid = activeUid else {
            return []
        }
        let sessionId = activeSessionId
        inventoryRequestSeq += 1
        let requestSeq = inventoryRequestSeq
        isLoadingInventory = true
        defer {
            if inventoryRequestSeq == requestSeq {
                isLoadingInventory = false
                hasLoadedInventory = true
            }
        }

        do {
            let nextLists = try await apiClient.listSharedLists(expectedUid: uid, expectedSessionId: sessionId)
            guard activeUid == uid && activeSessionId == sessionId && inventoryRequestSeq == requestSeq else {
                return lists
            }

            let prevById = Dictionary(lists.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
            let nextById = Dictionary(nextLists.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
            let knownIds = Set(prevById.keys)
                .union(snapshotsByListId.keys)
                .union(snapshotRequestSeqByListId.keys)

            for knownId in knownIds {
                guard let nextItem = nextById[knownId] else {
                    purgeListLocal(knownId, notifyReason: nil)
                    continue
                }
                let prevMembership = prevById[knownId]?.membershipInstanceId
                    ?? snapshotsByListId[knownId]?.list.membershipInstanceId
                if let prevMembership, prevMembership != nextItem.membershipInstanceId {
                    bumpEpoch(knownId)
                    snapshotsByListId.removeValue(forKey: knownId)
                    invitesByListId.removeValue(forKey: knownId)
                    snapshotRevisionByListId.removeValue(forKey: knownId)
                    appliedMutationRevisionByListId.removeValue(forKey: knownId)
                    clearRecoverableDrafts(forListId: knownId)
                    if conflictState?.listId == knownId {
                        conflictState = nil
                    }
                }
            }

            lists = nextLists
            return nextLists
        } catch {
            if activeUid == uid && activeSessionId == sessionId {
                lastErrorMessage = error.localizedDescription
            }
            return lists
        }
    }

    func refreshSnapshot(listId: String, force: Bool = false) async {
        _ = await loadSnapshot(listId: listId, force: force)
    }

    func canOpenSharedTask(listId: String, taskId: String) async -> Bool {
        guard await loadSnapshot(listId: listId, force: true),
              let snapshot = snapshotsByListId[listId] else { return false }
        return snapshot.tasks.contains { $0.id == taskId && $0.deletedAt == nil && $0.value != nil }
    }

    private func loadSnapshot(listId: String, force: Bool = false) async -> Bool {
        guard let uid = activeUid else { return false }
        let sessionId = activeSessionId
        let startEpoch = listEpochByListId[listId, default: 0]
        let startMembershipId = currentMembershipInstanceId(for: listId)
        let reqSeq = snapshotRequestSeqByListId[listId, default: 0] + 1
        snapshotRequestSeqByListId[listId] = reqSeq
        loadingSnapshotIds.insert(listId)

        defer {
            if snapshotRequestSeqByListId[listId] == reqSeq {
                loadingSnapshotIds.remove(listId)
            }
        }

        let knownRevision = force ? nil : snapshotRevisionByListId[listId]

        do {
            let result = try await apiClient.fetchSnapshot(
                listId: listId,
                knownRevision: knownRevision,
                expectedUid: uid,
                expectedSessionId: sessionId
            )

            guard isCurrentListSession(
                listId: listId,
                uid: uid,
                sessionId: sessionId,
                startEpoch: startEpoch,
                reqSeq: reqSeq
            ) else { return false }

            switch result {
            case .notModified(let etag):
                if let etag, !etag.isEmpty {
                    snapshotRevisionByListId[listId] = etag
                }
            case .updated(let snapshot, let etag):
                let membershipChanged = startMembershipId != nil && startMembershipId != snapshot.list.membershipInstanceId
                if membershipChanged {
                    appliedMutationRevisionByListId.removeValue(forKey: listId)
                    clearRecoverableDrafts(forListId: listId)
                    if conflictState?.listId == listId {
                        conflictState = nil
                    }
                } else if let appliedRev = appliedMutationRevisionByListId[listId],
                          compareRevisions(snapshot.list.listRevision, appliedRev) < 0
                {
                    // Access was confirmed. Keep the newer snapshot for this membership.
                    return snapshotsByListId[listId]?.list.membershipInstanceId == snapshot.list.membershipInstanceId
                }
                snapshotRevisionByListId[listId] = etag ?? snapshot.list.listRevision
                snapshotsByListId[listId] = snapshot
                reconcileSummaryWithSnapshot(snapshot)
            }
            return true
        } catch let apiError as SharedApiError where apiError.code == "not_a_member" {
            guard activeUid == uid,
                  activeSessionId == sessionId,
                  listEpochByListId[listId, default: 0] == startEpoch,
                  currentMembershipInstanceId(for: listId) == startMembershipId
            else { return false }
            purgeListLocal(listId, notifyReason: "你已不在该共享清单中，已返回个人待办")
        } catch {
            if isCurrentListSession(
                listId: listId,
                uid: uid,
                sessionId: sessionId,
                startEpoch: startEpoch,
                reqSeq: reqSeq
            ) {
                lastErrorMessage = error.localizedDescription
            }
        }
        return false
    }

    func createSharedList(title: String) async throws -> SharedListSummary {
        guard let uid = activeUid else {
            throw SharedApiError(status: 401, code: "not_authenticated", message: "请先登录")
        }
        let sessionId = activeSessionId
        let startEpoch = sessionEpoch
        let summary = try await apiClient.createSharedList(
            id: nil,
            title: title,
            displayName: activeDisplayName,
            avatarUrl: activeAvatarUrl,
            expectedUid: uid,
            expectedSessionId: sessionId
        )
        try ensureSameSession(uid: uid, sessionId: sessionId, startEpoch: startEpoch)
        inventoryRequestSeq += 1
        upsertSummary(summary)
        return summary
    }

    func createSharedListIdempotent(
        id: String,
        title: String,
        expectedUid: String? = nil,
        expectedSessionId: String? = nil
    ) async throws -> SharedListSummary {
        guard let uid = activeUid else {
            throw SharedApiError(status: 401, code: "not_authenticated", message: "请先登录")
        }
        let sessionId = activeSessionId
        if let expectedUid, expectedUid != uid || expectedSessionId != sessionId {
            throw SharedApiError(status: 409, code: "session_changed", message: "账号会话已切换，已取消操作")
        }
        let startEpoch = sessionEpoch
        let summary = try await apiClient.createSharedList(
            id: id,
            title: title,
            displayName: activeDisplayName,
            avatarUrl: activeAvatarUrl,
            expectedUid: uid,
            expectedSessionId: sessionId
        )
        try ensureSameSession(uid: uid, sessionId: sessionId, startEpoch: startEpoch)
        inventoryRequestSeq += 1
        upsertSummary(summary)
        return summary
    }

    func updateSharedList(
        listId: String,
        title: String? = nil,
        allowCollaboratorDelete: Bool? = nil,
        groupTags: [String]? = nil
    ) async throws -> SharedListSummary {
        guard let uid = activeUid else {
            throw SharedApiError(status: 401, code: "not_authenticated", message: "请先登录")
        }
        let sessionId = activeSessionId
        let startEpoch = sessionEpoch
        let updated = try await apiClient.updateSharedList(
            listId: listId,
            title: title,
            allowCollaboratorDelete: allowCollaboratorDelete,
            groupTags: groupTags,
            expectedUid: uid,
            expectedSessionId: sessionId
        )
        try ensureSameSession(uid: uid, sessionId: sessionId, startEpoch: startEpoch)
        inventoryRequestSeq += 1
        upsertSummary(updated)
        if var snap = snapshotsByListId[listId] {
            snap.list.title = updated.title
            snap.list.allowCollaboratorDelete = updated.allowCollaboratorDelete
            snap.list.groupTags = updated.groupTags
            snap.list.listRevision = updated.listRevision
            snap.list.updatedAt = updated.updatedAt
            snapshotsByListId[listId] = snap
        }
        return updated
    }

    func updateSharedListGroupTags(listId: String, groupTags: [String]) async throws -> SharedListSummary {
        try await updateSharedList(
            listId: listId,
            groupTags: TodoTagHelper.normalizeGroupTags(groupTags)
        )
    }

    func renameSharedListTag(
        listId: String,
        fromTag: String,
        toTag: String
    ) async throws -> SharedRenameTagResult {
        guard let uid = activeUid else {
            throw SharedApiError(status: 401, code: "not_authenticated", message: "请先登录")
        }
        let sessionId = activeSessionId
        let startEpoch = sessionEpoch
        let res = try await apiClient.renameSharedListTag(
            listId: listId,
            fromTag: fromTag,
            toTag: toTag,
            expectedUid: uid,
            expectedSessionId: sessionId
        )
        try ensureSameSession(uid: uid, sessionId: sessionId, startEpoch: startEpoch)
        inventoryRequestSeq += 1
        upsertSummary(res.list)
        await refreshSnapshot(listId: listId, force: true)
        await refreshInventory()
        return res
    }

    func renameSharedList(listId: String, title: String) async throws -> SharedListSummary {
        try await updateSharedList(listId: listId, title: title, allowCollaboratorDelete: nil, groupTags: nil)
    }

    func dissolveSharedList(listId: String) async throws {
        guard let uid = activeUid else {
            throw SharedApiError(status: 401, code: "not_authenticated", message: "请先登录")
        }
        let sessionId = activeSessionId
        let startEpoch = sessionEpoch
        try await apiClient.dissolveSharedList(
            listId: listId,
            expectedUid: uid,
            expectedSessionId: sessionId
        )
        try ensureSameSession(uid: uid, sessionId: sessionId, startEpoch: startEpoch)
        inventoryRequestSeq += 1
        purgeListLocal(listId, notifyReason: nil)
    }

    func mutateTask(
        listId: String,
        taskId: String,
        expectedVersion: Int,
        value: SharedTaskValue?,
        mutationId: String = UUID().uuidString.lowercased(),
        allowVersionConflictQuickRetry: Bool = false,
        expectedUid: String? = nil,
        expectedSessionId: String? = nil,
        expectedMembershipInstanceId: String? = nil
    ) async throws -> SharedMutationOutcome {
        guard let uid = activeUid else {
            throw SharedApiError(status: 401, code: "not_authenticated", message: "请先登录")
        }
        let sessionId = activeSessionId
        if let expectedUid, expectedUid != uid || expectedSessionId != sessionId {
            throw SharedApiError(status: 409, code: "session_changed", message: "账号会话已切换，已取消操作")
        }
        if let expectedMembershipInstanceId {
            guard let current = currentMembershipInstanceId(for: listId),
                  !expectedMembershipInstanceId.isEmpty,
                  lists.contains(where: { $0.id == listId && $0.membershipInstanceId == expectedMembershipInstanceId }),
                  current == expectedMembershipInstanceId
            else {
                throw SharedApiError(status: 409, code: "membership_changed", message: "共享清单成员状态已改变，请重新选择清单")
            }
        }
        guard let membershipInstanceId = currentMembershipInstanceId(for: listId) else {
            await refreshSnapshot(listId: listId, force: true)
            guard let refreshedMembership = currentMembershipInstanceId(for: listId) else {
                throw SharedApiError(status: 409, code: "membership_changed", message: "清单状态尚未就绪，请稍后重试")
            }
            return try await executeMutationWithGuards(
                listId: listId,
                taskId: taskId,
                membershipInstanceId: refreshedMembership,
                expectedVersion: expectedVersion,
                value: value,
                mutationId: mutationId,
                allowVersionConflictQuickRetry: allowVersionConflictQuickRetry,
                uid: uid,
                sessionId: sessionId
            )
        }
        return try await executeMutationWithGuards(
            listId: listId,
            taskId: taskId,
            membershipInstanceId: membershipInstanceId,
            expectedVersion: expectedVersion,
            value: value,
            mutationId: mutationId,
            allowVersionConflictQuickRetry: allowVersionConflictQuickRetry,
            uid: uid,
            sessionId: sessionId
        )
    }

    private func executeMutationWithGuards(
        listId: String,
        taskId: String,
        membershipInstanceId: String,
        expectedVersion: Int,
        value: SharedTaskValue?,
        mutationId: String,
        allowVersionConflictQuickRetry: Bool,
        uid: String,
        sessionId: String?
    ) async throws -> SharedMutationOutcome {
        let startEpoch = listEpochByListId[listId, default: 0]
        let previous = snapshotsByListId[listId]?.tasks.first {
            $0.id == taskId && $0.version == expectedVersion && $0.deletedAt == nil
        }?.value
        let initiatedCompletion = value?.isCompleted == true && previous?.isCompleted == false
        let unchecked = Set((previous?.checklistItems ?? []).filter { !$0.isChecked }.map(\.id))
        let checkedSteps = Set((value?.checklistItems ?? []).filter { $0.isChecked }.map(\.id)).intersection(unchecked)

        do {
            let outcome = try await apiClient.mutateTask(
                listId: listId,
                mutationId: mutationId,
                taskId: taskId,
                membershipInstanceId: membershipInstanceId,
                expectedVersion: expectedVersion,
                value: value,
                expectedUid: uid,
                expectedSessionId: sessionId
            )
            applyMutationOutcomeIfCurrent(
                listId: listId,
                taskId: taskId,
                outcome: outcome,
                initiatedCompletion: initiatedCompletion,
                checkedSteps: checkedSteps,
                uid: uid,
                sessionId: sessionId,
                startEpoch: startEpoch,
                startMembershipId: membershipInstanceId
            )
            return outcome
        } catch let apiError as SharedApiError {
            if apiError.code == "not_a_member" {
                if activeUid == uid,
                   activeSessionId == sessionId,
                   listEpochByListId[listId, default: 0] == startEpoch,
                   currentMembershipInstanceId(for: listId) == membershipInstanceId
                {
                    purgeListLocal(listId, notifyReason: "你已不在该共享清单中，已返回个人待办")
                }
                throw apiError
            }

            if apiError.code == "membership_changed" {
                if activeUid == uid && activeSessionId == sessionId {
                    await refreshInventory()
                    await refreshSnapshot(listId: listId, force: true)
                }
                throw apiError
            }

            if apiError.code == "version_conflict" {
                let serverTask = apiError.conflictTask
                if let serverTask,
                   activeUid == uid,
                   activeSessionId == sessionId,
                   listEpochByListId[listId, default: 0] == startEpoch,
                   currentMembershipInstanceId(for: listId) == membershipInstanceId
                {
                    applyConflictServerTask(listId: listId, serverTask: serverTask, listRevision: apiError.listRevision)
                }

                if allowVersionConflictQuickRetry,
                   let serverTask,
                   serverTask.deletedAt == nil,
                   var nextValue = serverTask.value,
                   let desiredStatus = value?.status,
                   activeUid == uid,
                   activeSessionId == sessionId,
                   listEpochByListId[listId, default: 0] == startEpoch,
                   currentMembershipInstanceId(for: listId) == membershipInstanceId
                {
                    let desiredCompleted = (desiredStatus == "completed")
                    if desiredCompleted == nextValue.isCompleted {
                        return SharedMutationOutcome(
                            task: serverTask,
                            listRevision: apiError.listRevision ?? snapshotsByListId[listId]?.list.listRevision ?? ""
                        )
                    }
                    nextValue.status = desiredStatus
                    let retryInitiatedCompletion = serverTask.value?.isCompleted == false && nextValue.isCompleted
                    let retryOutcome = try await apiClient.mutateTask(
                        listId: listId,
                        mutationId: UUID().uuidString.lowercased(),
                        taskId: taskId,
                        membershipInstanceId: membershipInstanceId,
                        expectedVersion: serverTask.version,
                        value: nextValue,
                        expectedUid: uid,
                        expectedSessionId: sessionId
                    )
                    applyMutationOutcomeIfCurrent(
                        listId: listId,
                        taskId: taskId,
                        outcome: retryOutcome,
                        initiatedCompletion: retryInitiatedCompletion,
                        uid: uid,
                        sessionId: sessionId,
                        startEpoch: startEpoch,
                        startMembershipId: membershipInstanceId
                    )
                    return retryOutcome
                }

                if activeUid == uid,
                   activeSessionId == sessionId,
                   listEpochByListId[listId, default: 0] == startEpoch,
                   currentMembershipInstanceId(for: listId) == membershipInstanceId
                {
                    conflictState = SharedConflictState(
                        listId: listId,
                        taskId: taskId,
                        code: apiError.code,
                        message: apiError.message,
                        serverTask: serverTask
                    )
                }
                throw apiError
            }

            throw apiError
        }
    }

    func loadInvites(listId: String) async {
        guard let uid = activeUid else { return }
        let sessionId = activeSessionId
        let startEpoch = listEpochByListId[listId, default: 0]
        loadingInviteIds.insert(listId)
        defer { loadingInviteIds.remove(listId) }

        do {
            let invites = try await apiClient.listInvites(listId: listId, expectedUid: uid, expectedSessionId: sessionId)
            guard activeUid == uid,
                  activeSessionId == sessionId,
                  listEpochByListId[listId, default: 0] == startEpoch
            else { return }
            invitesByListId[listId] = invites
        } catch {
            if activeUid == uid && activeSessionId == sessionId {
                lastErrorMessage = error.localizedDescription
            }
        }
    }

    func createInvite(listId: String, expiresInHours: Int? = nil, maxUses: Int? = nil) async throws -> CreatedSharedInvite {
        guard let uid = activeUid else {
            throw SharedApiError(status: 401, code: "not_authenticated", message: "请先登录")
        }
        let sessionId = activeSessionId
        let startEpoch = sessionEpoch
        let startListEpoch = listEpochByListId[listId, default: 0]
        let created = try await apiClient.createInvite(
            listId: listId,
            expiresInHours: expiresInHours,
            maxUses: maxUses,
            expectedUid: uid,
            expectedSessionId: sessionId
        )
        try ensureSameSession(uid: uid, sessionId: sessionId, startEpoch: startEpoch)
        if listEpochByListId[listId, default: 0] == startListEpoch {
            var current = invitesByListId[listId, default: []]
            current.insert(created.invite, at: 0)
            invitesByListId[listId] = current
        }
        return created
    }

    func revokeInvite(listId: String, inviteId: String) async throws {
        guard let uid = activeUid else {
            throw SharedApiError(status: 401, code: "not_authenticated", message: "请先登录")
        }
        let sessionId = activeSessionId
        let startEpoch = sessionEpoch
        let startListEpoch = listEpochByListId[listId, default: 0]
        try await apiClient.revokeInvite(
            listId: listId,
            inviteId: inviteId,
            expectedUid: uid,
            expectedSessionId: sessionId
        )
        try ensureSameSession(uid: uid, sessionId: sessionId, startEpoch: startEpoch)
        if listEpochByListId[listId, default: 0] == startListEpoch, var current = invitesByListId[listId] {
            current.removeAll { $0.id == inviteId }
            invitesByListId[listId] = current
        }
    }

    func setAdmin(listId: String, targetUid: String, isAdmin: Bool, listRevision: String) async throws {
        guard let uid = activeUid else {
            throw SharedApiError(status: 401, code: "not_authenticated", message: "请先登录")
        }
        let sessionId = activeSessionId
        let startEpoch = sessionEpoch
        try await apiClient.setAdmin(
            listId: listId,
            targetUid: targetUid,
            isAdmin: isAdmin,
            listRevision: listRevision,
            expectedUid: uid,
            expectedSessionId: sessionId
        )
        try ensureSameSession(uid: uid, sessionId: sessionId, startEpoch: startEpoch)
        inventoryRequestSeq += 1
        await refreshSnapshot(listId: listId, force: true)
        _ = await refreshInventory()
    }

    func removeMember(listId: String, targetUid: String) async throws {
        guard let uid = activeUid else {
            throw SharedApiError(status: 401, code: "not_authenticated", message: "请先登录")
        }
        let sessionId = activeSessionId
        let startEpoch = sessionEpoch
        try await apiClient.removeMember(
            listId: listId,
            targetUid: targetUid,
            expectedUid: uid,
            expectedSessionId: sessionId
        )
        try ensureSameSession(uid: uid, sessionId: sessionId, startEpoch: startEpoch)
        inventoryRequestSeq += 1
        if targetUid == "me" || targetUid == uid {
            purgeListLocal(listId, notifyReason: nil)
        } else {
            await refreshSnapshot(listId: listId, force: true)
            _ = await refreshInventory()
        }
    }

    func previewInvite(token: String) async throws -> SharedInvitePreview {
        guard let uid = activeUid else {
            throw SharedApiError(status: 401, code: "not_authenticated", message: "请先登录后再查看邀请")
        }
        let sessionId = activeSessionId
        let startEpoch = sessionEpoch
        let preview = try await apiClient.previewInvite(
            token: token,
            expectedUid: uid,
            expectedSessionId: sessionId
        )
        try ensureSameSession(uid: uid, sessionId: sessionId, startEpoch: startEpoch)
        return preview
    }

    func joinInvite(
        token: String,
        expectedUid: String? = nil,
        expectedSessionId: String? = nil
    ) async throws -> JoinSharedInviteResult {
        guard let uid = activeUid else {
            throw SharedApiError(status: 401, code: "not_authenticated", message: "请先登录后再加入共享清单")
        }
        let sessionId = activeSessionId
        if let expectedUid, expectedUid != uid || expectedSessionId != sessionId {
            throw SharedApiError(status: 409, code: "session_changed", message: "账号会话已切换，已取消加入")
        }
        let startEpoch = sessionEpoch
        let result = try await apiClient.joinInvite(
            token: token,
            displayName: activeDisplayName,
            avatarUrl: activeAvatarUrl,
            expectedUid: uid,
            expectedSessionId: sessionId
        )
        try ensureSameSession(uid: uid, sessionId: sessionId, startEpoch: startEpoch)
        inventoryRequestSeq += 1
        upsertSummary(result.list)
        await refreshSnapshot(listId: result.list.id, force: true)
        return result
    }

    // MARK: - Internal Invariants

    private func ensureSameSession(uid: String, sessionId: String?, startEpoch: Int) throws {
        guard activeUid == uid, activeSessionId == sessionId, sessionEpoch == startEpoch else {
            throw SharedApiError(status: 409, code: "session_changed", message: "账号会话已切换")
        }
    }

    private func isCurrentListSession(
        listId: String,
        uid: String,
        sessionId: String?,
        startEpoch: Int,
        reqSeq: Int
    ) -> Bool {
        activeUid == uid &&
            activeSessionId == sessionId &&
            listEpochByListId[listId, default: 0] == startEpoch &&
            snapshotRequestSeqByListId[listId] == reqSeq
    }

    func currentMembershipInstanceId(for listId: String) -> String? {
        snapshotsByListId[listId]?.list.membershipInstanceId
            ?? lists.first(where: { $0.id == listId })?.membershipInstanceId
    }

    private func bumpEpoch(_ listId: String) {
        listEpochByListId[listId, default: 0] += 1
    }

    private func purgeListLocal(_ listId: String, notifyReason: String?) {
        bumpEpoch(listId)
        lists.removeAll { $0.id == listId }
        snapshotsByListId.removeValue(forKey: listId)
        invitesByListId.removeValue(forKey: listId)
        snapshotRevisionByListId.removeValue(forKey: listId)
        appliedMutationRevisionByListId.removeValue(forKey: listId)
        clearRecoverableDrafts(forListId: listId)
        loadingSnapshotIds.remove(listId)
        loadingInviteIds.remove(listId)
        if conflictState?.listId == listId {
            conflictState = nil
        }
        if let notifyReason, !notifyReason.isEmpty {
            removedListNotice = notifyReason
        }
    }

    private func upsertSummary(_ summary: SharedListSummary) {
        if let idx = lists.firstIndex(where: { $0.id == summary.id }) {
            let prev = lists[idx]
            if prev.membershipInstanceId != summary.membershipInstanceId {
                bumpEpoch(summary.id)
                snapshotsByListId.removeValue(forKey: summary.id)
                snapshotRevisionByListId.removeValue(forKey: summary.id)
                appliedMutationRevisionByListId.removeValue(forKey: summary.id)
                clearRecoverableDrafts(forListId: summary.id)
                if conflictState?.listId == summary.id {
                    conflictState = nil
                }
            }
            lists[idx] = summary
        } else {
            lists.insert(summary, at: 0)
        }
    }

    private func applyMutationOutcomeIfCurrent(
        listId: String,
        taskId: String,
        outcome: SharedMutationOutcome,
        initiatedCompletion: Bool,
        checkedSteps: Set<String> = [],
        uid: String,
        sessionId: String?,
        startEpoch: Int,
        startMembershipId: String
    ) {
        guard activeUid == uid,
              activeSessionId == sessionId,
              listEpochByListId[listId, default: 0] == startEpoch,
              currentMembershipInstanceId(for: listId) == startMembershipId
        else { return }

        let playIfCompleted = {
            guard let task = outcome.task, task.deletedAt == nil, let saved = task.value,
                  (initiatedCompletion && saved.isCompleted)
                    || saved.checklistItems?.contains(where: { $0.isChecked && checkedSteps.contains($0.id) }) == true
            else { return }
            let completionKey = "\(uid)|\(sessionId ?? "")|\(listId)|\(taskId)|\(task.version)"
            if !self.playedCompletionKeys.contains(completionKey) {
                self.playedCompletionKeys.insert(completionKey)
                self.onTaskCompleted()
            }
        }

        guard var snap = snapshotsByListId[listId] else {
            if let currentApplied = appliedMutationRevisionByListId[listId],
               compareRevisions(outcome.listRevision, currentApplied) < 0
            {
                return
            }
            appliedMutationRevisionByListId[listId] = outcome.listRevision
            playIfCompleted()
            return
        }

        let currentFloorRev = maxRevision(
            appliedMutationRevisionByListId[listId],
            snap.list.listRevision
        )
        if let currentFloorRev, compareRevisions(outcome.listRevision, currentFloorRev) < 0 {
            // Replayed mutation older than current list state must not resurrect deleted or older tasks.
            return
        }

        if let task = outcome.task {
            if let existingIdx = snap.tasks.firstIndex(where: { $0.id == task.id }) {
                if task.version < snap.tasks[existingIdx].version || snap.tasks[existingIdx].deletedAt != nil {
                    return
                }
                if task.deletedAt != nil || task.value == nil {
                    snap.tasks.remove(at: existingIdx)
                } else {
                    snap.tasks[existingIdx] = task
                }
            } else if task.deletedAt == nil && task.value != nil {
                snap.tasks.insert(task, at: 0)
            }
        } else {
            snap.tasks.removeAll { $0.id == taskId }
        }

        snap.list.listRevision = outcome.listRevision
        appliedMutationRevisionByListId[listId] = outcome.listRevision
        if outcome.task == nil || outcome.task?.deletedAt != nil || outcome.task?.value == nil {
            recoverableDrafts.removeValue(forKey: "\(listId)::\(taskId)")
        }
        snapshotsByListId[listId] = snap
        reconcileSummaryWithSnapshot(snap)
        playIfCompleted()
    }

    private func applyConflictServerTask(
        listId: String,
        serverTask: SharedTaskRecord,
        listRevision: String?
    ) {
        guard var snap = snapshotsByListId[listId] else { return }
        if let listRevision {
            let floorRev = maxRevision(appliedMutationRevisionByListId[listId], snap.list.listRevision)
            if let floorRev, compareRevisions(listRevision, floorRev) < 0 {
                // Stale conflict payload must never reinsert or regress newer list state.
                return
            }
        }
        if let existingIdx = snap.tasks.firstIndex(where: { $0.id == serverTask.id }) {
            if serverTask.version >= snap.tasks[existingIdx].version {
                if serverTask.deletedAt != nil || serverTask.value == nil {
                    snap.tasks.remove(at: existingIdx)
                } else {
                    snap.tasks[existingIdx] = serverTask
                }
            }
        } else if serverTask.deletedAt == nil && serverTask.value != nil {
            snap.tasks.insert(serverTask, at: 0)
        }
        if let listRevision, compareRevisions(listRevision, snap.list.listRevision) >= 0 {
            snap.list.listRevision = listRevision
            appliedMutationRevisionByListId[listId] = listRevision
        }
        snapshotsByListId[listId] = snap
        reconcileSummaryWithSnapshot(snap)
    }

    private func reconcileSummaryWithSnapshot(_ snapshot: SharedListSnapshot) {
        let activeCount = snapshot.tasks.filter { $0.deletedAt == nil && $0.value?.isCompleted == false }.count
        let completedCount = snapshot.tasks.filter { $0.deletedAt == nil && $0.value?.isCompleted == true }.count
        let activeMembers = snapshot.members.filter(\.active)
        if let idx = lists.firstIndex(where: { $0.id == snapshot.list.id }) {
            var item = lists[idx]
            item.isAdmin = snapshot.list.isAdmin
            item.title = snapshot.list.title
            item.listRevision = snapshot.list.listRevision
            item.updatedAt = snapshot.list.updatedAt
            item.activeTaskCount = activeCount
            item.completedTaskCount = completedCount
            item.memberCount = activeMembers.count
            item.membersPreview = activeMembers.prefix(4).map {
                SharedMemberPreview(
                    uid: $0.uid,
                    displayName: $0.displayName,
                    avatarUrl: $0.avatarUrl,
                    role: $0.role ?? .editor
                )
            }
            lists[idx] = item
        }
    }

    private func compareRevisions(_ lhs: String, _ rhs: String) -> Int {
        if let l = Int64(lhs), let r = Int64(rhs) {
            if l < r { return -1 }
            if l > r { return 1 }
            return 0
        }
        if lhs < rhs { return -1 }
        if lhs > rhs { return 1 }
        return 0
    }

    private func maxRevision(_ a: String?, _ b: String?) -> String? {
        switch (a, b) {
        case (nil, nil): return nil
        case let (x?, nil): return x
        case let (nil, y?): return y
        case let (x?, y?): return compareRevisions(x, y) >= 0 ? x : y
        }
    }
}
