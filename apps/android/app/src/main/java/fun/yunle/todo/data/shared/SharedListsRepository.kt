package `fun`.yunle.todo.data.shared

import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.data.model.TodoTagHelper
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.UUID

data class SharedListsUiState(
    val activeUid: String? = null,
    val activeSessionId: String? = null,
    val activeDisplayName: String? = null,
    val activeAvatarUrl: String? = null,
    val lists: List<SharedListSummary> = emptyList(),
    val snapshotsByListId: Map<String, SharedListSnapshot> = emptyMap(),
    val invitesByListId: Map<String, List<SharedInviteSummary>> = emptyMap(),
    val isLoadingInventory: Boolean = false,
    val hasLoadedInventory: Boolean = false,
    val loadingSnapshotIds: Set<String> = emptySet(),
    val loadingInviteIds: Set<String> = emptySet(),
    val conflictState: SharedConflictState? = null,
    val lastErrorMessage: String? = null,
    val removedListNotice: String? = null,
)

class SharedListsRepository(
    private val apiClient: SharedListApiClient,
    private val onTaskCompleted: () -> Unit = {},
) {
    private val lock = Any()
    private val _state = MutableStateFlow(SharedListsUiState())
    val state: StateFlow<SharedListsUiState> = _state.asStateFlow()

    /**
     * Track snapshot ETag (`snapshotRevisionByListId`) separately from `appliedMutationRevisionByListId`
     * so single-task mutations never advance the conditional `If-None-Match` ETag.
     */
    private val snapshotRevisionByListId = mutableMapOf<String, String>()
    private val appliedMutationRevisionByListId = mutableMapOf<String, String>()
    private val playedCompletionKeys = mutableSetOf<String>()
    private val listEpochByListId = mutableMapOf<String, Int>()
    private val snapshotRequestSeqByListId = mutableMapOf<String, Int>()
    private var inventoryRequestSeq: Int = 0
    private var sessionEpoch: Int = 0
    private var lastSyncedProfileKey: String? = null

    fun setSession(uid: String?, sessionId: String?, displayName: String?, avatarUrl: String? = null) {
        val trimmedUid = uid?.trim()?.takeIf { it.isNotEmpty() && it != TodoConfig.LOCAL_UID }
        val normalizedAvatar = avatarUrl?.trim()?.takeIf { it.isNotEmpty() }
        synchronized(lock) {
            val current = _state.value
            if (trimmedUid == current.activeUid && sessionId == current.activeSessionId) {
                if (displayName != current.activeDisplayName || normalizedAvatar != current.activeAvatarUrl) {
                    _state.value = current.copy(
                        activeDisplayName = displayName,
                        activeAvatarUrl = normalizedAvatar,
                    )
                }
                return
            }
            resetLocked()
            sessionEpoch += 1
            _state.value = SharedListsUiState(
                activeUid = trimmedUid,
                activeSessionId = sessionId,
                activeDisplayName = displayName,
                activeAvatarUrl = normalizedAvatar,
            )
        }
    }

    fun reset() {
        synchronized(lock) {
            resetLocked()
        }
    }

    private fun resetLocked() {
        sessionEpoch += 1
        inventoryRequestSeq += 1
        lastSyncedProfileKey = null
        snapshotRevisionByListId.clear()
        appliedMutationRevisionByListId.clear()
        playedCompletionKeys.clear()
        listEpochByListId.clear()
        snapshotRequestSeqByListId.clear()
        _state.value = SharedListsUiState()
    }

    fun clearError() {
        synchronized(lock) {
            _state.value = _state.value.copy(lastErrorMessage = null)
        }
    }

    fun clearConflict() {
        synchronized(lock) {
            _state.value = _state.value.copy(conflictState = null)
        }
    }

    fun clearRemovedListNotice() {
        synchronized(lock) {
            _state.value = _state.value.copy(removedListNotice = null)
        }
    }

    suspend fun syncProfileIfNeeded(displayName: String?, avatarUrl: String?) {
        val trimmed = displayName?.trim()?.takeIf { it.isNotEmpty() } ?: return
        val normalizedAvatar = avatarUrl?.trim()?.takeIf { it.isNotEmpty() }
        val (uid, sessionId, startEpoch, profileKey) = synchronized(lock) {
            val s = _state.value
            val u = s.activeUid ?: return
            val key = "$u|${s.activeSessionId.orEmpty()}|$trimmed|${normalizedAvatar ?: "__null__"}"
            if (lastSyncedProfileKey == key) return
            Quad(u, s.activeSessionId, sessionEpoch, key)
        }
        val synced = runCatching {
            apiClient.upsertProfile(
                displayName = trimmed,
                avatarUrl = normalizedAvatar,
                updateAvatar = true,
                expectedUid = uid,
                expectedSessionId = sessionId,
            )
        }.isSuccess
        if (synced) {
            synchronized(lock) {
                val s = _state.value
                if (s.activeUid == uid && s.activeSessionId == sessionId && sessionEpoch == startEpoch) {
                    lastSyncedProfileKey = profileKey
                }
            }
        }
    }

    suspend fun refreshInventory(
        expectedUid: String? = null,
        expectedSessionId: String? = null,
    ): List<SharedListSummary> {
        val (uid, sessionId, reqSeq) = synchronized(lock) {
            val s = _state.value
            val u = s.activeUid ?: return emptyList()
            if (expectedUid != null && (u != expectedUid || s.activeSessionId != expectedSessionId)) {
                return s.lists
            }
            inventoryRequestSeq += 1
            _state.value = s.copy(isLoadingInventory = true)
            Triple(u, s.activeSessionId, inventoryRequestSeq)
        }

        return try {
            val nextLists = apiClient.listSharedLists(uid, sessionId)
            synchronized(lock) {
                val s = _state.value
                if (s.activeUid != uid || s.activeSessionId != sessionId || inventoryRequestSeq != reqSeq) {
                    return s.lists
                }
                val prevById = s.lists.associateBy { it.id }
                val nextById = nextLists.associateBy { it.id }
                val knownIds = prevById.keys + s.snapshotsByListId.keys + snapshotRequestSeqByListId.keys

                for (knownId in knownIds) {
                    val nextItem = nextById[knownId]
                    if (nextItem == null) {
                        purgeListLocalLocked(knownId, notifyReason = null)
                        continue
                    }
                    val prevMembership = prevById[knownId]?.membershipInstanceId
                        ?: s.snapshotsByListId[knownId]?.list?.membershipInstanceId
                    if (prevMembership != null && prevMembership != nextItem.membershipInstanceId) {
                        bumpEpochLocked(knownId)
                        snapshotRevisionByListId.remove(knownId)
                        appliedMutationRevisionByListId.remove(knownId)
                        val cur = _state.value
                        _state.value = cur.copy(
                            snapshotsByListId = cur.snapshotsByListId - knownId,
                            invitesByListId = cur.invitesByListId - knownId,
                        )
                    }
                }

                _state.value = _state.value.copy(
                    lists = nextLists,
                    isLoadingInventory = false,
                    hasLoadedInventory = true,
                )
                nextLists
            }
        } catch (e: Exception) {
            synchronized(lock) {
                val s = _state.value
                if (s.activeUid == uid && s.activeSessionId == sessionId && inventoryRequestSeq == reqSeq) {
                    _state.value = s.copy(
                        isLoadingInventory = false,
                        hasLoadedInventory = true,
                        lastErrorMessage = e.message ?: "加载共享清单失败",
                    )
                }
                _state.value.lists
            }
        }
    }

    suspend fun refreshSnapshot(listId: String, force: Boolean = false) {
        val (uid, sessionId, startEpoch, startMembership, reqSeq, knownRevision) = synchronized(lock) {
            val s = _state.value
            val u = s.activeUid ?: return
            val epoch = listEpochByListId[listId] ?: 0
            val membership = currentMembershipInstanceIdLocked(listId)
            val seq = (snapshotRequestSeqByListId[listId] ?: 0) + 1
            snapshotRequestSeqByListId[listId] = seq
            _state.value = s.copy(loadingSnapshotIds = s.loadingSnapshotIds + listId)
            SnapshotCallGuard(
                uid = u,
                sessionId = s.activeSessionId,
                startEpoch = epoch,
                startMembership = membership,
                reqSeq = seq,
                knownRevision = if (force) null else snapshotRevisionByListId[listId],
            )
        }

        try {
            val result = apiClient.fetchSnapshot(listId, knownRevision, uid, sessionId)
            synchronized(lock) {
                if (!isCurrentListSessionLocked(listId, uid, sessionId, startEpoch, reqSeq)) {
                    clearSnapshotLoadingIfSeqLocked(listId, reqSeq)
                    return
                }
                when (result) {
                    is SharedSnapshotFetchResult.NotModified -> {
                        if (!result.etag.isNullOrBlank()) {
                            snapshotRevisionByListId[listId] = result.etag
                        }
                        clearSnapshotLoadingIfSeqLocked(listId, reqSeq)
                    }
                    is SharedSnapshotFetchResult.Updated -> {
                        val appliedRev = appliedMutationRevisionByListId[listId]
                        if (appliedRev != null && compareRevisions(result.snapshot.list.listRevision, appliedRev) < 0) {
                            clearSnapshotLoadingIfSeqLocked(listId, reqSeq)
                            return
                        }
                        snapshotRevisionByListId[listId] = result.etag ?: result.snapshot.list.listRevision
                        val cur = _state.value
                        val nextSnapshots = cur.snapshotsByListId + (listId to result.snapshot)
                        val nextLists = reconcileSummaryWithSnapshot(cur.lists, result.snapshot)
                        _state.value = cur.copy(
                            lists = nextLists,
                            snapshotsByListId = nextSnapshots,
                            loadingSnapshotIds = cur.loadingSnapshotIds - listId,
                        )
                    }
                }
            }
        } catch (e: SharedApiException) {
            synchronized(lock) {
                clearSnapshotLoadingIfSeqLocked(listId, reqSeq)
                val s = _state.value
                if (e.code == "not_a_member") {
                    if (s.activeUid == uid &&
                        s.activeSessionId == sessionId &&
                        (listEpochByListId[listId] ?: 0) == startEpoch &&
                        currentMembershipInstanceIdLocked(listId) == startMembership
                    ) {
                        purgeListLocalLocked(listId, notifyReason = "你已不在该共享清单中，已返回个人待办")
                    }
                } else if (isCurrentListSessionLocked(listId, uid, sessionId, startEpoch, reqSeq)) {
                    _state.value = _state.value.copy(lastErrorMessage = e.message)
                }
            }
        } catch (e: Exception) {
            synchronized(lock) {
                clearSnapshotLoadingIfSeqLocked(listId, reqSeq)
                if (isCurrentListSessionLocked(listId, uid, sessionId, startEpoch, reqSeq)) {
                    _state.value = _state.value.copy(lastErrorMessage = e.message ?: "刷新共享清单失败")
                }
            }
        }
    }

    suspend fun createSharedListIdempotent(
        id: String,
        title: String,
        expectedUid: String? = null,
        expectedSessionId: String? = null,
    ): SharedListSummary {
        val (uid, sessionId, displayName, avatarUrl, startEpoch) = synchronized(lock) {
            val s = _state.value
            val u = s.activeUid ?: throw SharedApiException(401, "not_authenticated", "请先登录")
            if (expectedUid != null && (u != expectedUid || s.activeSessionId != expectedSessionId)) {
                throw SharedApiException(409, "session_changed", "账号会话已切换，已取消操作")
            }
            ProfileSessionGuard(u, s.activeSessionId, s.activeDisplayName, s.activeAvatarUrl, sessionEpoch)
        }
        val summary = apiClient.createSharedList(
            id = id,
            title = title,
            displayName = displayName,
            avatarUrl = avatarUrl,
            expectedUid = uid,
            expectedSessionId = sessionId,
        )
        synchronized(lock) {
            ensureSameSessionLocked(uid, sessionId, startEpoch)
            inventoryRequestSeq += 1
            upsertSummaryLocked(summary)
        }
        return summary
    }

    suspend fun updateSharedList(
        listId: String,
        title: String? = null,
        allowCollaboratorDelete: Boolean? = null,
        groupTags: List<String>? = null,
    ): SharedListSummary {
        val (uid, sessionId, startEpoch) = synchronized(lock) {
            val s = _state.value
            val u = s.activeUid ?: throw SharedApiException(401, "not_authenticated", "请先登录")
            Triple(u, s.activeSessionId, sessionEpoch)
        }
        val updated = apiClient.updateSharedList(
            listId = listId,
            title = title,
            allowCollaboratorDelete = allowCollaboratorDelete,
            groupTags = groupTags,
            expectedUid = uid,
            expectedSessionId = sessionId,
        )
        synchronized(lock) {
            ensureSameSessionLocked(uid, sessionId, startEpoch)
            inventoryRequestSeq += 1
            upsertSummaryLocked(updated)
            val curSnap = _state.value.snapshotsByListId[listId]
            if (curSnap != null) {
                val nextSnap = curSnap.copy(
                    list = curSnap.list.copy(
                        title = updated.title,
                        allowCollaboratorDelete = updated.allowCollaboratorDelete,
                        groupTags = updated.groupTags,
                        listRevision = updated.listRevision,
                        updatedAt = updated.updatedAt,
                    ),
                )
                _state.value = _state.value.copy(snapshotsByListId = _state.value.snapshotsByListId + (listId to nextSnap))
            }
        }
        return updated
    }

    suspend fun updateSharedListGroupTags(listId: String, groupTags: List<String>): SharedListSummary =
        updateSharedList(
            listId = listId,
            groupTags = TodoTagHelper.normalizeGroupTags(groupTags),
        )

    suspend fun renameSharedListTag(
        listId: String,
        fromTag: String,
        toTag: String,
    ): SharedRenameTagResult {
        val (uid, sessionId, startEpoch) = synchronized(lock) {
            val s = _state.value
            val u = s.activeUid ?: throw SharedApiException(401, "not_authenticated", "请先登录")
            Triple(u, s.activeSessionId, sessionEpoch)
        }
        val res = apiClient.renameSharedListTag(
            listId = listId,
            fromTag = fromTag,
            toTag = toTag,
            expectedUid = uid,
            expectedSessionId = sessionId,
        )
        synchronized(lock) {
            ensureSameSessionLocked(uid, sessionId, startEpoch)
            inventoryRequestSeq += 1
            upsertSummaryLocked(res.list)
        }
        refreshSnapshot(listId = listId, force = true)
        refreshInventory()
        return res
    }

    suspend fun renameSharedList(listId: String, title: String): SharedListSummary =
        updateSharedList(listId = listId, title = title, allowCollaboratorDelete = null, groupTags = null)

    suspend fun dissolveSharedList(listId: String) {
        val (uid, sessionId, startEpoch) = synchronized(lock) {
            val s = _state.value
            val u = s.activeUid ?: throw SharedApiException(401, "not_authenticated", "请先登录")
            Triple(u, s.activeSessionId, sessionEpoch)
        }
        apiClient.dissolveSharedList(listId, uid, sessionId)
        synchronized(lock) {
            ensureSameSessionLocked(uid, sessionId, startEpoch)
            inventoryRequestSeq += 1
            purgeListLocalLocked(listId, notifyReason = null)
        }
    }

    suspend fun mutateTask(
        listId: String,
        taskId: String,
        expectedVersion: Int,
        value: SharedTaskValue?,
        mutationId: String = UUID.randomUUID().toString().lowercase(),
        allowVersionConflictQuickRetry: Boolean = false,
        expectedUid: String? = null,
        expectedSessionId: String? = null,
        expectedMembershipInstanceId: String? = null,
    ): SharedMutationOutcome {
        val (uid, sessionId, initialMembership) = synchronized(lock) {
            val s = _state.value
            val u = s.activeUid ?: throw SharedApiException(401, "not_authenticated", "请先登录")
            if (expectedUid != null && (u != expectedUid || s.activeSessionId != expectedSessionId)) {
                throw SharedApiException(409, "session_changed", "账号会话已切换，已取消操作")
            }
            val currentMembership = currentMembershipInstanceIdLocked(listId)
            if (expectedMembershipInstanceId != null &&
                (expectedMembershipInstanceId.isEmpty() || currentMembership != expectedMembershipInstanceId ||
                    s.lists.none { it.id == listId && it.membershipInstanceId == expectedMembershipInstanceId })
            ) {
                throw SharedApiException(409, "membership_changed", "共享清单成员状态已改变，请重新选择清单")
            }
            Triple(u, s.activeSessionId, currentMembership)
        }
        val membershipInstanceId = if (initialMembership != null) {
            initialMembership
        } else {
            refreshSnapshot(listId, force = true)
            synchronized(lock) { currentMembershipInstanceIdLocked(listId) }
                ?: throw SharedApiException(409, "membership_changed", "清单状态尚未就绪，请稍后重试")
        }

        val (startEpoch, initiatedCompletion, checkedSteps) = synchronized(lock) {
            val epoch = listEpochByListId[listId] ?: 0
            val snap = _state.value.snapshotsByListId[listId]
            val previous = snap?.tasks?.firstOrNull {
                it.id == taskId && it.version == expectedVersion && it.deletedAt == null
            }?.value
            val completing = value?.isCompleted == true && previous?.isCompleted == false
            val unchecked = previous?.checklistItems.orEmpty().filterNot { it.isChecked }.map { it.id }.toSet()
            val checked = value?.checklistItems.orEmpty().filter { it.isChecked }.map { it.id }.intersect(unchecked)
            Triple(epoch, completing, checked)
        }

        return try {
            val outcome = apiClient.mutateTask(
                listId = listId,
                mutationId = mutationId,
                taskId = taskId,
                membershipInstanceId = membershipInstanceId,
                expectedVersion = expectedVersion,
                value = value,
                expectedUid = uid,
                expectedSessionId = sessionId,
            )
            synchronized(lock) {
                applyMutationOutcomeIfCurrentLocked(
                    listId = listId,
                    taskId = taskId,
                    outcome = outcome,
                    initiatedCompletion = initiatedCompletion,
                    checkedSteps = checkedSteps,
                    uid = uid,
                    sessionId = sessionId,
                    startEpoch = startEpoch,
                    startMembershipId = membershipInstanceId,
                )
            }
            outcome
        } catch (e: SharedApiException) {
            when (e.code) {
                "not_a_member" -> {
                    synchronized(lock) {
                        val s = _state.value
                        if (s.activeUid == uid &&
                            s.activeSessionId == sessionId &&
                            (listEpochByListId[listId] ?: 0) == startEpoch &&
                            currentMembershipInstanceIdLocked(listId) == membershipInstanceId
                        ) {
                            purgeListLocalLocked(listId, notifyReason = "你已不在该共享清单中，已返回个人待办")
                        }
                    }
                    throw e
                }
                "membership_changed" -> {
                    val stillSameSession = synchronized(lock) {
                        _state.value.activeUid == uid && _state.value.activeSessionId == sessionId
                    }
                    if (stillSameSession) {
                        refreshInventory()
                        refreshSnapshot(listId, force = true)
                    }
                    throw e
                }
                "version_conflict" -> {
                    val serverTask = e.conflictTask
                    val canQuickRetry = synchronized(lock) {
                        val s = _state.value
                        val sameContext = s.activeUid == uid &&
                            s.activeSessionId == sessionId &&
                            (listEpochByListId[listId] ?: 0) == startEpoch &&
                            currentMembershipInstanceIdLocked(listId) == membershipInstanceId
                        if (sameContext && serverTask != null) {
                            applyConflictServerTaskLocked(listId, serverTask, e.listRevision)
                        }
                        sameContext &&
                            allowVersionConflictQuickRetry &&
                            serverTask != null &&
                            serverTask.deletedAt == null &&
                            serverTask.value != null &&
                            value != null
                    }
                    if (canQuickRetry && serverTask?.value != null && value != null) {
                        if (value.isCompleted == serverTask.value.isCompleted) {
                            return SharedMutationOutcome(
                                task = serverTask,
                                listRevision = e.listRevision
                                    ?: _state.value.snapshotsByListId[listId]?.list?.listRevision
                                    ?: "",
                            )
                        }
                        val retryInitiatedCompletion = !serverTask.value.isCompleted && value.isCompleted
                        val retryValue = serverTask.value.copy(status = value.status)
                        val retryOutcome = apiClient.mutateTask(
                            listId = listId,
                            mutationId = UUID.randomUUID().toString().lowercase(),
                            taskId = taskId,
                            membershipInstanceId = membershipInstanceId,
                            expectedVersion = serverTask.version,
                            value = retryValue,
                            expectedUid = uid,
                            expectedSessionId = sessionId,
                        )
                        synchronized(lock) {
                            applyMutationOutcomeIfCurrentLocked(
                                listId = listId,
                                taskId = taskId,
                                outcome = retryOutcome,
                                initiatedCompletion = retryInitiatedCompletion,
                                uid = uid,
                                sessionId = sessionId,
                                startEpoch = startEpoch,
                                startMembershipId = membershipInstanceId,
                            )
                        }
                        return retryOutcome
                    }
                    synchronized(lock) {
                        val s = _state.value
                        if (s.activeUid == uid &&
                            s.activeSessionId == sessionId &&
                            (listEpochByListId[listId] ?: 0) == startEpoch &&
                            currentMembershipInstanceIdLocked(listId) == membershipInstanceId
                        ) {
                            _state.value = s.copy(
                                conflictState = SharedConflictState(
                                    listId = listId,
                                    taskId = taskId,
                                    code = e.code,
                                    message = e.message,
                                    serverTask = serverTask,
                                ),
                            )
                        }
                    }
                    throw e
                }
                else -> throw e
            }
        }
    }

    suspend fun loadInvites(listId: String) {
        val (uid, sessionId, startEpoch) = synchronized(lock) {
            val s = _state.value
            val u = s.activeUid ?: return
            _state.value = s.copy(loadingInviteIds = s.loadingInviteIds + listId)
            Triple(u, s.activeSessionId, listEpochByListId[listId] ?: 0)
        }
        try {
            val invites = apiClient.listInvites(listId, uid, sessionId)
            synchronized(lock) {
                val s = _state.value
                val nextLoading = s.loadingInviteIds - listId
                if (s.activeUid == uid &&
                    s.activeSessionId == sessionId &&
                    (listEpochByListId[listId] ?: 0) == startEpoch
                ) {
                    _state.value = s.copy(
                        invitesByListId = s.invitesByListId + (listId to invites),
                        loadingInviteIds = nextLoading,
                    )
                } else {
                    _state.value = s.copy(loadingInviteIds = nextLoading)
                }
            }
        } catch (e: Exception) {
            synchronized(lock) {
                val s = _state.value
                _state.value = s.copy(
                    loadingInviteIds = s.loadingInviteIds - listId,
                    lastErrorMessage = if (s.activeUid == uid && s.activeSessionId == sessionId) {
                        e.message ?: "加载邀请列表失败"
                    } else {
                        s.lastErrorMessage
                    },
                )
            }
        }
    }

    suspend fun createInvite(listId: String, expiresInHours: Int? = null, maxUses: Int? = null): CreatedSharedInvite {
        val (uid, sessionId, startEpoch, startListEpoch) = synchronized(lock) {
            val s = _state.value
            val u = s.activeUid ?: throw SharedApiException(401, "not_authenticated", "请先登录")
            Quad(u, s.activeSessionId, sessionEpoch, listEpochByListId[listId] ?: 0)
        }
        val created = apiClient.createInvite(listId, expiresInHours, maxUses, uid, sessionId)
        synchronized(lock) {
            ensureSameSessionLocked(uid, sessionId, startEpoch)
            if ((listEpochByListId[listId] ?: 0) == startListEpoch) {
                val existing = _state.value.invitesByListId[listId].orEmpty()
                _state.value = _state.value.copy(
                    invitesByListId = _state.value.invitesByListId + (listId to (listOf(created.invite) + existing)),
                )
            }
        }
        return created
    }

    suspend fun revokeInvite(listId: String, inviteId: String) {
        val (uid, sessionId, startEpoch, startListEpoch) = synchronized(lock) {
            val s = _state.value
            val u = s.activeUid ?: throw SharedApiException(401, "not_authenticated", "请先登录")
            Quad(u, s.activeSessionId, sessionEpoch, listEpochByListId[listId] ?: 0)
        }
        apiClient.revokeInvite(listId, inviteId, uid, sessionId)
        synchronized(lock) {
            ensureSameSessionLocked(uid, sessionId, startEpoch)
            if ((listEpochByListId[listId] ?: 0) == startListEpoch) {
                val existing = _state.value.invitesByListId[listId].orEmpty().filterNot { it.id == inviteId }
                _state.value = _state.value.copy(
                    invitesByListId = _state.value.invitesByListId + (listId to existing),
                )
            }
        }
    }

    suspend fun setAdmin(listId: String, targetUid: String, isAdmin: Boolean, listRevision: String) {
        val (uid, sessionId, startEpoch) = synchronized(lock) {
            val s = _state.value
            val u = s.activeUid ?: throw SharedApiException(401, "not_authenticated", "请先登录")
            Triple(u, s.activeSessionId, sessionEpoch)
        }
        apiClient.setAdmin(listId, targetUid, isAdmin, listRevision, uid, sessionId)
        synchronized(lock) {
            ensureSameSessionLocked(uid, sessionId, startEpoch)
            inventoryRequestSeq += 1
        }
        refreshSnapshot(listId, force = true)
        refreshInventory(expectedUid = uid, expectedSessionId = sessionId)
    }

    suspend fun removeMember(listId: String, targetUid: String) {
        val (uid, sessionId, startEpoch) = synchronized(lock) {
            val s = _state.value
            val u = s.activeUid ?: throw SharedApiException(401, "not_authenticated", "请先登录")
            Triple(u, s.activeSessionId, sessionEpoch)
        }
        apiClient.removeMember(listId, targetUid, uid, sessionId)
        synchronized(lock) {
            ensureSameSessionLocked(uid, sessionId, startEpoch)
            inventoryRequestSeq += 1
            if (targetUid == "me" || targetUid == uid) {
                purgeListLocalLocked(listId, notifyReason = null)
            }
        }
        if (targetUid != "me" && targetUid != uid) {
            refreshSnapshot(listId, force = true)
            refreshInventory(expectedUid = uid, expectedSessionId = sessionId)
        }
    }

    suspend fun previewInvite(
        token: String,
        expectedUid: String? = null,
        expectedSessionId: String? = null,
    ): SharedInvitePreview {
        val (uid, sessionId, startEpoch) = synchronized(lock) {
            val s = _state.value
            val u = s.activeUid ?: throw SharedApiException(401, "not_authenticated", "请先登录后再查看邀请")
            if (expectedUid != null && (u != expectedUid || s.activeSessionId != expectedSessionId)) {
                throw SharedApiException(409, "session_changed", "账号会话已切换")
            }
            Triple(u, s.activeSessionId, sessionEpoch)
        }
        val preview = apiClient.previewInvite(token, uid, sessionId)
        synchronized(lock) {
            ensureSameSessionLocked(uid, sessionId, startEpoch)
        }
        return preview
    }

    suspend fun joinInvite(
        token: String,
        expectedUid: String? = null,
        expectedSessionId: String? = null,
    ): JoinSharedInviteResult {
        val (uid, sessionId, displayName, avatarUrl, startEpoch) = synchronized(lock) {
            val s = _state.value
            val u = s.activeUid ?: throw SharedApiException(401, "not_authenticated", "请先登录后再加入共享清单")
            if (expectedUid != null && (u != expectedUid || s.activeSessionId != expectedSessionId)) {
                throw SharedApiException(409, "session_changed", "账号会话已切换，已取消加入")
            }
            ProfileSessionGuard(u, s.activeSessionId, s.activeDisplayName, s.activeAvatarUrl, sessionEpoch)
        }
        val result = apiClient.joinInvite(token, displayName, avatarUrl, uid, sessionId)
        synchronized(lock) {
            ensureSameSessionLocked(uid, sessionId, startEpoch)
            inventoryRequestSeq += 1
            upsertSummaryLocked(result.list)
        }
        refreshSnapshot(result.list.id, force = true)
        return result
    }

    private fun ensureSameSessionLocked(uid: String, sessionId: String?, startEpoch: Int) {
        val s = _state.value
        if (s.activeUid != uid || s.activeSessionId != sessionId || sessionEpoch != startEpoch) {
            throw SharedApiException(409, "session_changed", "账号会话已切换")
        }
    }

    private data class Quad<A, B, C, D>(
        val first: A,
        val second: B,
        val third: C,
        val fourth: D,
    )

    // MARK: - Internal Invariants

    private fun isCurrentListSessionLocked(
        listId: String,
        uid: String,
        sessionId: String?,
        startEpoch: Int,
        reqSeq: Int,
    ): Boolean {
        val s = _state.value
        return s.activeUid == uid &&
            s.activeSessionId == sessionId &&
            (listEpochByListId[listId] ?: 0) == startEpoch &&
            snapshotRequestSeqByListId[listId] == reqSeq
    }

    private fun clearSnapshotLoadingIfSeqLocked(listId: String, reqSeq: Int) {
        if (snapshotRequestSeqByListId[listId] == reqSeq) {
            _state.value = _state.value.copy(loadingSnapshotIds = _state.value.loadingSnapshotIds - listId)
        }
    }

    private fun currentMembershipInstanceIdLocked(listId: String): String? {
        val s = _state.value
        return s.snapshotsByListId[listId]?.list?.membershipInstanceId
            ?: s.lists.firstOrNull { it.id == listId }?.membershipInstanceId
    }

    private fun bumpEpochLocked(listId: String) {
        listEpochByListId[listId] = (listEpochByListId[listId] ?: 0) + 1
    }

    private fun purgeListLocalLocked(listId: String, notifyReason: String?) {
        bumpEpochLocked(listId)
        snapshotRevisionByListId.remove(listId)
        appliedMutationRevisionByListId.remove(listId)
        val s = _state.value
        _state.value = s.copy(
            lists = s.lists.filterNot { it.id == listId },
            snapshotsByListId = s.snapshotsByListId - listId,
            invitesByListId = s.invitesByListId - listId,
            loadingSnapshotIds = s.loadingSnapshotIds - listId,
            loadingInviteIds = s.loadingInviteIds - listId,
            conflictState = if (s.conflictState?.listId == listId) null else s.conflictState,
            removedListNotice = notifyReason?.takeIf { it.isNotBlank() } ?: s.removedListNotice,
        )
    }

    private fun upsertSummaryLocked(summary: SharedListSummary) {
        val s = _state.value
        val existingIdx = s.lists.indexOfFirst { it.id == summary.id }
        val nextLists = if (existingIdx >= 0) {
            val prev = s.lists[existingIdx]
            if (prev.membershipInstanceId != summary.membershipInstanceId) {
                bumpEpochLocked(summary.id)
                snapshotRevisionByListId.remove(summary.id)
                appliedMutationRevisionByListId.remove(summary.id)
                _state.value = _state.value.copy(snapshotsByListId = _state.value.snapshotsByListId - summary.id)
            }
            _state.value.lists.toMutableList().apply { set(existingIdx, summary) }
        } else {
            listOf(summary) + s.lists
        }
        _state.value = _state.value.copy(lists = nextLists)
    }

    private fun applyMutationOutcomeIfCurrentLocked(
        listId: String,
        taskId: String,
        outcome: SharedMutationOutcome,
        initiatedCompletion: Boolean,
        checkedSteps: Set<String> = emptySet(),
        uid: String,
        sessionId: String?,
        startEpoch: Int,
        startMembershipId: String,
    ) {
        val s = _state.value
        if (s.activeUid != uid ||
            s.activeSessionId != sessionId ||
            (listEpochByListId[listId] ?: 0) != startEpoch ||
            currentMembershipInstanceIdLocked(listId) != startMembershipId
        ) {
            return
        }

        fun notifyIfCompleted() {
            val completedTask = outcome.task ?: return
            val saved = completedTask.value ?: return
            val stepCompleted = saved.checklistItems.orEmpty().any { it.isChecked && it.id in checkedSteps }
            if (completedTask.deletedAt == null && ((initiatedCompletion && saved.isCompleted) || stepCompleted)) {
                val completionKey = "$uid|${sessionId ?: ""}|$listId|$taskId|${completedTask.version}"
                if (playedCompletionKeys.add(completionKey)) {
                    onTaskCompleted()
                }
            }
        }

        val snap = s.snapshotsByListId[listId]
        if (snap == null) {
            val curApplied = appliedMutationRevisionByListId[listId]
            if (curApplied == null || compareRevisions(outcome.listRevision, curApplied) >= 0) {
                appliedMutationRevisionByListId[listId] = outcome.listRevision
                notifyIfCompleted()
            }
            return
        }

        val floorRev = maxRevision(appliedMutationRevisionByListId[listId], snap.list.listRevision)
        if (floorRev != null && compareRevisions(outcome.listRevision, floorRev) < 0) {
            return
        }

        val nextTasks = snap.tasks.toMutableList()
        val task = outcome.task
        if (task != null) {
            val idx = nextTasks.indexOfFirst { it.id == task.id }
            if (idx >= 0) {
                if (task.version < nextTasks[idx].version || nextTasks[idx].deletedAt != null) {
                    return
                }
                if (task.deletedAt != null || task.value == null) {
                    nextTasks.removeAt(idx)
                } else {
                    nextTasks[idx] = task
                }
            } else if (task.deletedAt == null && task.value != null) {
                nextTasks.add(0, task)
            }
        } else {
            nextTasks.removeAll { it.id == taskId }
        }

        val nextSnap = snap.copy(
            list = snap.list.copy(listRevision = outcome.listRevision),
            tasks = nextTasks,
        )
        appliedMutationRevisionByListId[listId] = outcome.listRevision
        val nextLists = reconcileSummaryWithSnapshot(s.lists, nextSnap)
        _state.value = s.copy(
            lists = nextLists,
            snapshotsByListId = s.snapshotsByListId + (listId to nextSnap),
        )
        notifyIfCompleted()
    }

    private fun applyConflictServerTaskLocked(
        listId: String,
        serverTask: SharedTaskRecord,
        listRevision: String?,
    ) {
        val s = _state.value
        val snap = s.snapshotsByListId[listId] ?: return
        if (listRevision != null) {
            val floorRev = maxRevision(appliedMutationRevisionByListId[listId], snap.list.listRevision)
            if (floorRev != null && compareRevisions(listRevision, floorRev) < 0) {
                return
            }
        }
        val nextTasks = snap.tasks.toMutableList()
        val idx = nextTasks.indexOfFirst { it.id == serverTask.id }
        if (idx >= 0) {
            if (serverTask.version >= nextTasks[idx].version) {
                if (serverTask.deletedAt != null || serverTask.value == null) {
                    nextTasks.removeAt(idx)
                } else {
                    nextTasks[idx] = serverTask
                }
            }
        } else if (serverTask.deletedAt == null && serverTask.value != null) {
            nextTasks.add(0, serverTask)
        }
        val nextRev = if (listRevision != null && compareRevisions(listRevision, snap.list.listRevision) >= 0) {
            appliedMutationRevisionByListId[listId] = listRevision
            listRevision
        } else {
            snap.list.listRevision
        }
        val nextSnap = snap.copy(
            list = snap.list.copy(listRevision = nextRev),
            tasks = nextTasks,
        )
        _state.value = s.copy(
            lists = reconcileSummaryWithSnapshot(s.lists, nextSnap),
            snapshotsByListId = s.snapshotsByListId + (listId to nextSnap),
        )
    }

    private fun reconcileSummaryWithSnapshot(
        lists: List<SharedListSummary>,
        snapshot: SharedListSnapshot,
    ): List<SharedListSummary> {
        val activeCount = snapshot.tasks.count { it.deletedAt == null && it.value?.isCompleted == false }
        val completedCount = snapshot.tasks.count { it.deletedAt == null && it.value?.isCompleted == true }
        val activeMembers = snapshot.members.filter { it.active }
        return lists.map { item ->
            if (item.id == snapshot.list.id) {
                item.copy(
                    isAdmin = snapshot.list.isAdmin,
                    title = snapshot.list.title,
                    listRevision = snapshot.list.listRevision,
                    updatedAt = snapshot.list.updatedAt,
                    activeTaskCount = activeCount,
                    completedTaskCount = completedCount,
                    memberCount = activeMembers.size,
                    membersPreview = activeMembers.take(4).map {
                        SharedMemberPreview(
                            uid = it.uid,
                            displayName = it.displayName,
                            avatarUrl = it.avatarUrl,
                            role = it.role ?: SharedListRole.EDITOR,
                        )
                    },
                )
            } else {
                item
            }
        }
    }

    private fun compareRevisions(lhs: String, rhs: String): Int {
        val l = lhs.toLongOrNull()
        val r = rhs.toLongOrNull()
        if (l != null && r != null) return l.compareTo(r)
        return lhs.compareTo(rhs)
    }

    private fun maxRevision(a: String?, b: String?): String? {
        if (a == null) return b
        if (b == null) return a
        return if (compareRevisions(a, b) >= 0) a else b
    }

    private data class SnapshotCallGuard(
        val uid: String,
        val sessionId: String?,
        val startEpoch: Int,
        val startMembership: String?,
        val reqSeq: Int,
        val knownRevision: String?,
    )

    private data class ProfileSessionGuard(
        val uid: String,
        val sessionId: String?,
        val displayName: String?,
        val avatarUrl: String?,
        val startEpoch: Int,
    )
}
