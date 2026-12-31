package `fun`.yunle.todo.ui.shared

import `fun`.yunle.todo.ui.tagAccent
import `fun`.yunle.todo.ui.EditableTagChip
import `fun`.yunle.todo.ui.checklistHandleReorder
import `fun`.yunle.todo.ui.checklistLongPressReorder
import `fun`.yunle.todo.ui.checklistReorderContainer
import `fun`.yunle.todo.ui.rememberChecklistDragReorderState
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.R
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.ui.ChecklistStepRow
import `fun`.yunle.todo.ui.TaskStatusBadge
import `fun`.yunle.todo.data.model.TodoStatus
import `fun`.yunle.todo.data.model.TodoTagHelper
import `fun`.yunle.todo.data.shared.SharedApiException
import `fun`.yunle.todo.data.shared.SharedChecklistItem
import `fun`.yunle.todo.data.shared.SharedCopyProjection
import `fun`.yunle.todo.data.shared.SharedLinkedResource
import `fun`.yunle.todo.data.shared.SharedListMember
import `fun`.yunle.todo.data.shared.SharedListRole
import `fun`.yunle.todo.data.shared.SharedListSnapshot
import `fun`.yunle.todo.data.shared.SharedListsRepository
import `fun`.yunle.todo.data.shared.SharedListsUiState
import `fun`.yunle.todo.data.shared.SharedTaskBody
import `fun`.yunle.todo.data.shared.SharedTaskDueDate
import `fun`.yunle.todo.data.shared.SharedTaskRecord
import `fun`.yunle.todo.data.shared.SharedTaskValue
import `fun`.yunle.todo.data.shared.safeSharedHttpUrl
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.ZoneId
import java.util.UUID

private data class SharedTaskPayloadBuild(
    val value: SharedTaskValue?,
    val validationError: String? = null,
    val hardError: Boolean = false,
)

private data class PendingFinalSharedSnapshot(
    val value: SharedTaskValue,
    val revision: Int,
)

private enum class FailedSharedOperation {
    SAVE,
    DELETE,
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun SharedTaskDetailSheet(
    listId: String,
    task: SharedTaskRecord,
    snapshot: SharedListSnapshot,
    sharedState: SharedListsUiState,
    repository: SharedListsRepository,
    availableTags: List<String> = emptyList(),
    saveScope: CoroutineScope = rememberCoroutineScope(),
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val capturedUid = remember(task.id) { sharedState.activeUid }
    val capturedSessionId = remember(task.id) { sharedState.activeSessionId }
    val capturedMembershipInstanceId = remember(task.id) { snapshot.list.membershipInstanceId }

    val initialVal = task.value
    var title by remember(task.id) { mutableStateOf(initialVal?.title.orEmpty()) }
    var completed by remember(task.id) { mutableStateOf(initialVal?.isCompleted == true) }
    var originalStatus by remember(task.id) { mutableStateOf(initialVal?.status ?: "notStarted") }
    var didEditStatus by remember(task.id) { mutableStateOf(false) }
    var importance by remember(task.id) { mutableStateOf(initialVal?.importance ?: "normal") }
    var dueDateKey by remember(task.id) { mutableStateOf(initialVal?.dueDateKey.orEmpty()) }
    var originalDueDateTime by remember(task.id) { mutableStateOf(initialVal?.dueDateTime) }
    var didEditDueDate by remember(task.id) { mutableStateOf(false) }
    var assigneeUid by remember(task.id) { mutableStateOf(initialVal?.assigneeUid.orEmpty()) }
    var noteText by remember(task.id) { mutableStateOf(initialVal?.body?.content.orEmpty()) }
    var checklistItems by remember(task.id) { mutableStateOf(initialVal?.checklistItems.orEmpty()) }
    var stepNameDrafts by remember(task.id) { mutableStateOf<Map<String, String>>(emptyMap()) }
    var linkedResources by remember(task.id) { mutableStateOf(initialVal?.linkedResources.orEmpty()) }
    var tags by remember(task.id) {
        mutableStateOf(TodoTagHelper.readTaskTags(initialVal?.tags.orEmpty()))
    }
    var tagsDirty by remember(task.id) { mutableStateOf(false) }

    var draftBaseVersion by remember(task.id) { mutableIntStateOf(task.version) }
    var draftRevision by remember(task.id) { mutableIntStateOf(0) }
    var isDirty by remember(task.id) { mutableStateOf(false) }
    var didSaveOnce by remember(task.id) { mutableStateOf(false) }
    var didDelete by remember(task.id) { mutableStateOf(false) }
    var isDraggingChecklist by remember(task.id) { mutableStateOf(false) }

    var newTagText by remember(task.id) { mutableStateOf("") }
    var newChecklistTitle by remember { mutableStateOf("") }
    var newLinkUrl by remember { mutableStateOf("") }
    var newLinkLabel by remember { mutableStateOf("") }
    var showAssigneeMenu by remember { mutableStateOf(false) }
    var showDeleteConfirm by remember { mutableStateOf(false) }
    var isSaving by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }

    var hadTitleFocus by remember(task.id) { mutableStateOf(false) }
    var hadDueFocus by remember(task.id) { mutableStateOf(false) }
    var hadNoteFocus by remember(task.id) { mutableStateOf(false) }
    var debounceJob by remember(task.id) { mutableStateOf<Job?>(null) }
    var saveLoopJob by remember(task.id) { mutableStateOf<Job?>(null) }
    var pendingLoopRerun by remember(task.id) { mutableStateOf(false) }
    var pendingShowValidationError by remember(task.id) { mutableStateOf(false) }
    var pendingIgnoreConflict by remember(task.id) { mutableStateOf(false) }
    var pendingVersionOverride by remember(task.id) { mutableStateOf<Int?>(null) }
    var pendingFinalSnapshot by remember(task.id) { mutableStateOf<PendingFinalSharedSnapshot?>(null) }
    var failedOperation by remember(task.id) { mutableStateOf(FailedSharedOperation.SAVE) }
    var isClosing by remember(task.id) { mutableStateOf(false) }

    fun clearPendingSaveState() {
        pendingFinalSnapshot = null
        pendingLoopRerun = false
        pendingShowValidationError = false
        pendingIgnoreConflict = false
        pendingVersionOverride = null
    }

    fun syncFromServerTask(server: SharedTaskRecord) {
        clearPendingSaveState()
        failedOperation = FailedSharedOperation.SAVE
        val v = server.value
        title = v?.title.orEmpty()
        completed = v?.isCompleted == true
        originalStatus = v?.status ?: "notStarted"
        didEditStatus = false
        importance = v?.importance ?: "normal"
        dueDateKey = v?.dueDateKey.orEmpty()
        originalDueDateTime = v?.dueDateTime
        didEditDueDate = false
        assigneeUid = v?.assigneeUid.orEmpty()
        noteText = v?.body?.content.orEmpty()
        checklistItems = v?.checklistItems.orEmpty()
        stepNameDrafts = emptyMap()
        linkedResources = v?.linkedResources.orEmpty()
        tags = TodoTagHelper.readTaskTags(v?.tags.orEmpty())
        tagsDirty = false
        newTagText = ""
        draftBaseVersion = server.version
        isDirty = false
        errorMessage = null
    }

    LaunchedEffect(task) {
        if (!isDirty && stepNameDrafts.isEmpty() && !isSaving && !isDraggingChecklist) {
            syncFromServerTask(task)
        }
    }

    val activeMembers = remember(snapshot.members) { snapshot.members.filter { it.active } }
    val conflict = sharedState.conflictState?.takeIf { it.listId == listId && it.taskId == task.id }
    val latestConflict by rememberUpdatedState(conflict)
    val canDelete = snapshot.list.canDeleteTask(task, sharedState.activeUid)

    fun buildPayload(includePendingTag: Boolean): SharedTaskPayloadBuild {
        val trimmedTitle = title.trim()
        if (trimmedTitle.isEmpty()) {
            return SharedTaskPayloadBuild(null, validationError = "待办标题不能为空", hardError = false)
        }
        if (trimmedTitle.contains('\u0000') || noteText.contains('\u0000')) {
            return SharedTaskPayloadBuild(null, validationError = "内容包含非法空字符", hardError = true)
        }
        val trimmedDue = dueDateKey.trim()
        if (trimmedDue.isNotEmpty() && !Regex("^\\d{4}-\\d{2}-\\d{2}$").matches(trimmedDue)) {
            return SharedTaskPayloadBuild(null, validationError = "截止日期请使用 YYYY-MM-DD 格式", hardError = false)
        }

        val pendingTagRaw = if (includePendingTag) newTagText.trim() else ""
        val effectiveTags: List<String>
        val effectiveTagsDirty: Boolean
        if (pendingTagRaw.isNotEmpty()) {
            if (pendingTagRaw.contains('\u0000') || TodoTagHelper.hasUnpairedSurrogate(pendingTagRaw)) {
                return SharedTaskPayloadBuild(null, validationError = "标签包含无效字符", hardError = true)
            }
            val merged = TodoTagHelper.mergeNewTag(tags, pendingTagRaw)
            if (merged.error != null) {
                return SharedTaskPayloadBuild(null, validationError = merged.error, hardError = true)
            }
            effectiveTags = merged.next
            effectiveTagsDirty = tagsDirty || effectiveTags != tags
        } else {
            effectiveTags = tags
            effectiveTagsDirty = tagsDirty
        }
        val cleanedNote = noteText.trim()
        val cleanedChecklist = ArrayList<SharedChecklistItem>(checklistItems.size)
        for (item in checklistItems) {
            val name = item.displayName.trim()
            if (name.isEmpty()) continue
            val nameLen = name.codePointCount(0, name.length)
            if (nameLen > TodoRepository.MAX_TITLE_LENGTH) {
                return SharedTaskPayloadBuild(null, validationError = "子步骤最多 ${TodoRepository.MAX_TITLE_LENGTH} 个字符（当前 $nameLen）", hardError = true)
            }
            cleanedChecklist.add(
                SharedChecklistItem(
                    id = item.id.trim().ifEmpty { UUID.randomUUID().toString().lowercase() },
                    displayName = name,
                    isChecked = item.isChecked,
                ),
            )
        }
        val cleanedLinks = linkedResources.mapNotNull { link ->
            val safe = safeSharedHttpUrl(link.webUrl) ?: return@mapNotNull null
            SharedLinkedResource(
                id = link.id,
                webUrl = safe,
                displayName = link.displayName?.trim()?.takeIf { it.isNotEmpty() },
            )
        }

        val resolvedStatus = if (didEditStatus) {
            if (completed) "completed" else "notStarted"
        } else {
            originalStatus
        }
        val resolvedDueDateTime = if (didEditDueDate) {
            trimmedDue.takeIf { it.isNotEmpty() }?.let {
                SharedTaskDueDate(dateTime = "${it}T00:00:00", timeZone = ZoneId.systemDefault().id)
            }
        } else {
            originalDueDateTime
        }

        val value = SharedTaskValue(
            title = trimmedTitle.take(500),
            status = resolvedStatus,
            importance = importance,
            body = cleanedNote.takeIf { it.isNotEmpty() }?.let { SharedTaskBody(content = it, contentType = "text") },
            dueDateTime = resolvedDueDateTime,
            checklistItems = cleanedChecklist.takeIf { it.isNotEmpty() },
            linkedResources = cleanedLinks.takeIf { it.isNotEmpty() },
            assigneeUid = assigneeUid.takeIf { it.isNotBlank() },
            tags = when {
                effectiveTags.isNotEmpty() -> effectiveTags
                effectiveTagsDirty -> emptyList()
                else -> null
            },
        )

        if (SharedCopyProjection.exceedsPayloadLimit(value)) {
            return SharedTaskPayloadBuild(null, validationError = "待办内容超过 32 KB 单条限制，请精简备注或子步骤", hardError = true)
        }
        return SharedTaskPayloadBuild(value)
    }

    val latestBuildPayload by rememberUpdatedState { buildPayload(includePendingTag = false) }
    val latestApplyBaseline by rememberUpdatedState { saved: SharedTaskRecord ->
        val v = saved.value
        originalStatus = v?.status ?: "notStarted"
        didEditStatus = false
        originalDueDateTime = v?.dueDateTime
        didEditDueDate = false
    }

    fun startSaveLoop(
        showValidationError: Boolean,
        ignoreConflict: Boolean = false,
        expectedVersionOverride: Int? = null,
    ): Job? {
        if (didDelete || (!ignoreConflict && latestConflict != null)) return null
        if (saveLoopJob?.isActive == true) {
            pendingLoopRerun = true
            pendingShowValidationError = pendingShowValidationError || showValidationError
            pendingIgnoreConflict = pendingIgnoreConflict || ignoreConflict
            if (expectedVersionOverride != null) {
                pendingVersionOverride = expectedVersionOverride
            }
            return saveLoopJob
        }
        val launched = saveScope.launch {
            isSaving = true
            var bypassConflictOnce = ignoreConflict
            var versionOverride = expectedVersionOverride
            var showValidation = showValidationError
            try {
                while (true) {
                    val finalSnap = pendingFinalSnapshot
                    pendingFinalSnapshot = null
                    pendingLoopRerun = false
                    if (didDelete || (!bypassConflictOnce && latestConflict != null)) break
                    bypassConflictOnce = false

                    val valueToSave: SharedTaskValue
                    val submittedRevision: Int
                    if (finalSnap != null) {
                        valueToSave = finalSnap.value
                        submittedRevision = finalSnap.revision
                    } else {
                        val built = latestBuildPayload()
                        if (built.validationError != null) {
                            if (built.hardError || showValidation) {
                                clearPendingSaveState()
                                failedOperation = FailedSharedOperation.SAVE
                                errorMessage = built.validationError
                            }
                            break
                        }
                        valueToSave = built.value ?: break
                        submittedRevision = draftRevision
                    }

                    val expectedVer = versionOverride ?: draftBaseVersion
                    versionOverride = null
                    errorMessage = null
                    try {
                        val outcome = repository.mutateTask(
                            listId = listId,
                            taskId = task.id,
                            expectedVersion = expectedVer,
                            value = valueToSave,
                            expectedUid = capturedUid,
                            expectedSessionId = capturedSessionId,
                            expectedMembershipInstanceId = capturedMembershipInstanceId,
                        )
                        val saved = outcome.task
                        if (saved != null) {
                            draftBaseVersion = saved.version
                            didSaveOnce = true
                            if (draftRevision == submittedRevision && !pendingLoopRerun) {
                                latestApplyBaseline(saved)
                                if (finalSnap != null && newTagText.isNotBlank()) {
                                    tags = TodoTagHelper.readTaskTags(saved.value?.tags.orEmpty())
                                    tagsDirty = false
                                    newTagText = ""
                                }
                            }
                        }
                        if (pendingFinalSnapshot == null && !pendingLoopRerun && draftRevision == submittedRevision) {
                            isDirty = false
                            break
                        }
                        if (draftRevision != submittedRevision && !pendingLoopRerun) {
                            debounceJob?.cancel()
                        }
                        if (pendingLoopRerun) {
                            bypassConflictOnce = pendingIgnoreConflict
                            pendingIgnoreConflict = false
                            if (pendingVersionOverride != null) {
                                versionOverride = pendingVersionOverride
                                pendingVersionOverride = null
                            }
                            showValidation = pendingShowValidationError
                            pendingShowValidationError = false
                        }
                    } catch (e: SharedApiException) {
                        clearPendingSaveState()
                        if (e.code == "version_conflict") {
                            errorMessage = null
                            break
                        }
                        failedOperation = FailedSharedOperation.SAVE
                        errorMessage = e.message ?: "保存失败"
                        break
                    } catch (e: Exception) {
                        clearPendingSaveState()
                        failedOperation = FailedSharedOperation.SAVE
                        errorMessage = e.message ?: "保存失败"
                        break
                    }
                }
            } finally {
                isSaving = false
            }
        }
        saveLoopJob = launched
        return launched
    }

    fun scheduleAutoSave(
        immediate: Boolean,
        showValidationError: Boolean = false,
        ignoreConflict: Boolean = false,
        expectedVersionOverride: Int? = null,
    ) {
        debounceJob?.cancel()
        if (didDelete || (!ignoreConflict && latestConflict != null)) return
        if (immediate) {
            startSaveLoop(
                showValidationError = showValidationError,
                ignoreConflict = ignoreConflict,
                expectedVersionOverride = expectedVersionOverride,
            )
        } else {
            debounceJob = saveScope.launch {
                delay(600L)
                startSaveLoop(showValidationError = false)
            }
        }
    }

    fun markDirtyAndSave(immediate: Boolean) {
        failedOperation = FailedSharedOperation.SAVE
        isDirty = true
        draftRevision += 1
        scheduleAutoSave(immediate = immediate)
    }

    fun commitSharedStepName(stepId: String): Boolean {
        val raw = stepNameDrafts[stepId] ?: return true
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) {
            stepNameDrafts = stepNameDrafts - stepId
            if (!isDirty && stepNameDrafts.isEmpty()) {
                syncFromServerTask(task)
            }
            return true
        }
        val len = trimmed.codePointCount(0, trimmed.length)
        if (len > TodoRepository.MAX_TITLE_LENGTH) {
            errorMessage = "子步骤最多 ${TodoRepository.MAX_TITLE_LENGTH} 个字符（当前 $len）"
            return false
        }
        val liveIdx = checklistItems.indexOfFirst { it.id == stepId }
        if (liveIdx == -1 || checklistItems[liveIdx].displayName == trimmed) {
            stepNameDrafts = stepNameDrafts - stepId
            if (!isDirty && stepNameDrafts.isEmpty()) {
                syncFromServerTask(task)
            }
            return true
        }
        checklistItems = checklistItems.toMutableList().apply {
            set(liveIdx, checklistItems[liveIdx].copy(displayName = trimmed))
        }
        stepNameDrafts = stepNameDrafts - stepId
        markDirtyAndSave(immediate = true)
        return true
    }

    fun performDeleteTask() {
        debounceJob?.cancel()
        clearPendingSaveState()
        didDelete = true
        errorMessage = null
        saveScope.launch {
            saveLoopJob?.join()
            isSaving = true
            try {
                repository.mutateTask(
                    listId = listId,
                    taskId = task.id,
                    expectedVersion = draftBaseVersion,
                    value = null,
                    expectedUid = capturedUid,
                    expectedSessionId = capturedSessionId,
                    expectedMembershipInstanceId = capturedMembershipInstanceId,
                )
                onDismiss()
            } catch (e: SharedApiException) {
                didDelete = false
                if (e.code == "version_conflict") {
                    errorMessage = null
                } else {
                    failedOperation = FailedSharedOperation.DELETE
                    errorMessage = e.message ?: "删除失败"
                }
            } catch (e: Exception) {
                didDelete = false
                failedOperation = FailedSharedOperation.DELETE
                errorMessage = e.message ?: "删除失败"
            } finally {
                isSaving = false
            }
        }
    }

    fun dismissAndFlush() {
        debounceJob?.cancel()
        if (didDelete) {
            onDismiss()
            return
        }
        if (isClosing) return
        for (stepId in stepNameDrafts.keys.toList()) {
            if (!commitSharedStepName(stepId)) {
                saveScope.launch { sheetState.show() }
                return
            }
        }
        if (latestConflict != null) {
            if (!isDirty && newTagText.isBlank()) {
                onDismiss()
            } else {
                saveScope.launch { sheetState.show() }
            }
            return
        }
        if (!isDirty && newTagText.isBlank() && saveLoopJob?.isActive != true && errorMessage == null) {
            onDismiss()
            return
        }
        val built = buildPayload(includePendingTag = true)
        if (built.validationError != null) {
            errorMessage = built.validationError
            saveScope.launch { sheetState.show() }
            return
        }
        val snapshotValue = built.value
        if (snapshotValue == null) {
            saveScope.launch { sheetState.show() }
            return
        }
        if (newTagText.trim().isNotEmpty()) {
            draftRevision += 1
        }
        val finalRev = draftRevision
        pendingFinalSnapshot = PendingFinalSharedSnapshot(value = snapshotValue, revision = finalRev)
        isClosing = true
        saveScope.launch {
            try {
                val job = startSaveLoop(showValidationError = true)
                job?.join()
                if (errorMessage == null && latestConflict == null && !isDirty && pendingFinalSnapshot == null) {
                    newTagText = ""
                    onDismiss()
                } else {
                    sheetState.show()
                }
            } finally {
                isClosing = false
            }
        }
    }

    ModalBottomSheet(
        onDismissRequest = ::dismissAndFlush,
        sheetState = sheetState,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text("共享待办详情", style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.SemiBold))
                    val statusLabel = when {
                        conflict != null -> "存在协作冲突，已暂停自动保存"
                        isSaving -> "正在保存…"
                        errorMessage != null && failedOperation == FailedSharedOperation.DELETE -> "删除失败"
                        errorMessage != null -> "保存失败"
                        isDirty -> "等待自动保存…"
                        didSaveOnce -> "已自动保存"
                        else -> "修改将自动保存"
                    }
                    Text(
                        text = statusLabel,
                        style = MaterialTheme.typography.labelSmall,
                        color = when {
                            conflict != null || errorMessage != null -> MaterialTheme.colorScheme.error
                            else -> MaterialTheme.colorScheme.onSurfaceVariant
                        },
                    )
                }
                Row(
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (errorMessage != null && conflict == null) {
                        TextButton(onClick = {
                            if (failedOperation == FailedSharedOperation.DELETE) {
                                performDeleteTask()
                            } else {
                                scheduleAutoSave(immediate = true, showValidationError = true)
                            }
                        }) {
                            Text("重试")
                        }
                        TextButton(onClick = {
                            debounceJob?.cancel()
                            clearPendingSaveState()
                            onDismiss()
                        }) {
                            Text("放弃修改")
                        }
                    }
                    TextButton(
                        onClick = ::dismissAndFlush,
                        enabled = !isClosing,
                        modifier = Modifier.testTag("shared_task_detail_close_button"),
                    ) {
                        Text("完成")
                    }
                }
            }

            if (conflict != null) {
                Surface(
                    color = MaterialTheme.colorScheme.errorContainer,
                    shape = MaterialTheme.shapes.medium,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("检测到协作版本冲突", fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onErrorContainer)
                        Text(conflict.message, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onErrorContainer)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedButton(onClick = {
                                debounceJob?.cancel()
                                conflict.serverTask?.let(::syncFromServerTask)
                                repository.clearConflict()
                            }) {
                                Text("采用最新版本")
                            }
                            Button(onClick = {
                                val serverTask = conflict.serverTask
                                val serverVer = serverTask?.version
                                if (serverTask?.value != null) {
                                    if (!didEditStatus) {
                                        originalStatus = serverTask.value.status
                                        completed = serverTask.value.isCompleted
                                    }
                                    if (!didEditDueDate) {
                                        originalDueDateTime = serverTask.value.dueDateTime
                                    }
                                }
                                if (serverVer != null) {
                                    draftBaseVersion = serverVer
                                }
                                repository.clearConflict()
                                scheduleAutoSave(
                                    immediate = true,
                                    showValidationError = true,
                                    ignoreConflict = true,
                                    expectedVersionOverride = serverVer,
                                )
                            }) {
                                Text("覆盖我的修改")
                            }
                        }
                    }
                }
            }

            errorMessage?.let { msg ->
                Text(msg, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text("已完成", style = MaterialTheme.typography.bodyLarge)
                Switch(
                    checked = completed,
                    onCheckedChange = {
                        completed = it
                        didEditStatus = true
                        markDirtyAndSave(immediate = true)
                    },
                )
            }

            val effectiveStatus = if (didEditStatus) {
                if (completed) TodoStatus.COMPLETED else TodoStatus.NOT_STARTED
            } else {
                TodoStatus.fromWire(originalStatus)
            }
            if (effectiveStatus.secondaryStatusLabel != null) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "状态",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    TaskStatusBadge(
                        status = effectiveStatus,
                        testTag = "shared_task_detail_status_badge",
                    )
                }
            }

            OutlinedTextField(
                value = title,
                onValueChange = {
                    title = it
                    markDirtyAndSave(immediate = false)
                },
                label = { Text("待办标题") },
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(
                    onDone = {
                        if (isDirty) scheduleAutoSave(immediate = true, showValidationError = true)
                    },
                ),
                modifier = Modifier
                    .fillMaxWidth()
                    .onFocusChanged { focusState ->
                        if (hadTitleFocus && !focusState.isFocused && isDirty) {
                            scheduleAutoSave(immediate = true, showValidationError = true)
                        }
                        hadTitleFocus = focusState.isFocused
                    },
            )

            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf("low" to "低", "normal" to "普通", "high" to "重要").forEach { (key, label) ->
                    FilterChip(
                        selected = importance == key,
                        onClick = {
                            importance = key
                            markDirtyAndSave(immediate = true)
                        },
                        label = { Text(label) },
                    )
                }
            }

            Box {
                val assigneeLabel = activeMembers.firstOrNull { it.uid == assigneeUid }?.let { memberDisplayName(it) } ?: "未指派"
                OutlinedButton(
                    onClick = { showAssigneeMenu = true },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("指派成员：$assigneeLabel")
                }
                DropdownMenu(expanded = showAssigneeMenu, onDismissRequest = { showAssigneeMenu = false }) {
                    DropdownMenuItem(
                        text = { Text("未指派") },
                        onClick = {
                            assigneeUid = ""
                            showAssigneeMenu = false
                            markDirtyAndSave(immediate = true)
                        },
                    )
                    activeMembers.forEach { member ->
                        DropdownMenuItem(
                            text = { Text(memberDisplayName(member)) },
                            onClick = {
                                assigneeUid = member.uid
                                showAssigneeMenu = false
                                markDirtyAndSave(immediate = true)
                            },
                        )
                    }
                }
            }

            OutlinedTextField(
                value = dueDateKey,
                onValueChange = {
                    dueDateKey = it
                    didEditDueDate = true
                    markDirtyAndSave(immediate = false)
                },
                label = { Text("截止日期 (YYYY-MM-DD，留空清除)") },
                singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(
                    onDone = {
                        if (isDirty) scheduleAutoSave(immediate = true, showValidationError = true)
                    },
                ),
                modifier = Modifier
                    .fillMaxWidth()
                    .onFocusChanged { focusState ->
                        if (hadDueFocus && !focusState.isFocused && isDirty) {
                            scheduleAutoSave(immediate = true, showValidationError = true)
                        }
                        hadDueFocus = focusState.isFocused
                    },
            )

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = "标签 (${tags.size}/${TodoTagHelper.MAX_COUNT})",
                    style = MaterialTheme.typography.titleSmall,
                )
                if (tags.isNotEmpty()) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        tags.forEach { tag ->
                            val key = TodoTagHelper.tagKey(tag)
                            EditableTagChip(tag) {
                                tags = tags.filter { TodoTagHelper.tagKey(it) != key }
                                tagsDirty = true
                                markDirtyAndSave(immediate = true)
                            }
                        }
                    }
                }
                val addSharedTag: (String, Boolean) -> Unit = { raw, fromSuggestion ->
                    if (raw.contains('\u0000') || TodoTagHelper.hasUnpairedSurrogate(raw)) {
                        errorMessage = "标签包含无效字符"
                    } else {
                        val merged = TodoTagHelper.mergeNewTag(tags, raw)
                        if (merged.error != null) {
                            errorMessage = merged.error
                        } else {
                            val changed = merged.next != tags
                            if (changed) {
                                tags = merged.next
                                tagsDirty = true
                            }
                            if (!fromSuggestion) {
                                newTagText = ""
                            }
                            errorMessage = null
                            if (changed) {
                                markDirtyAndSave(immediate = true)
                            }
                        }
                    }
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedTextField(
                        value = newTagText,
                        onValueChange = { newTagText = it },
                        enabled = tags.size < TodoTagHelper.MAX_COUNT,
                        label = {
                            Text(
                                if (tags.size >= TodoTagHelper.MAX_COUNT) {
                                    "已达 ${TodoTagHelper.MAX_COUNT} 个标签上限"
                                } else {
                                    "添加标签（如 工作 / 红色类别）"
                                },
                            )
                        },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                        keyboardActions = KeyboardActions(
                            onDone = {
                                if (newTagText.isNotBlank()) addSharedTag(newTagText, false)
                            },
                        ),
                        modifier = Modifier.weight(1f),
                    )
                    if (newTagText.isNotBlank() && tags.size < TodoTagHelper.MAX_COUNT) {
                        TextButton(onClick = { addSharedTag(newTagText, false) }) {
                            Text("添加")
                        }
                    }
                }
                val existingTagKeys = tags.map { TodoTagHelper.tagKey(it) }.toSet()
                val tagSuggestions = remember(availableTags, tags) {
                    val seen = HashSet<String>(existingTagKeys)
                    val combined = ArrayList<String>()
                    for (tag in availableTags + TodoTagHelper.PRESETS) {
                        val cleaned = TodoTagHelper.normalizeSingle(tag, TodoTagHelper.MAX_LENGTH)
                        if (cleaned.isEmpty()) continue
                        val key = TodoTagHelper.canonicalKey(cleaned)
                        if (!seen.add(key)) continue
                        combined.add(cleaned)
                        if (combined.size >= 10) break
                    }
                    combined
                }
                if (tagSuggestions.isNotEmpty() && tags.size < TodoTagHelper.MAX_COUNT) {
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        tagSuggestions.forEach { tag ->
                            val dotColor = tagAccent(tag)
                            FilterChip(
                                selected = false,
                                onClick = { addSharedTag(tag, true) },
                                leadingIcon = {
                                    Box(
                                        modifier = Modifier
                                            .size(8.dp)
                                            .clip(CircleShape)
                                            .background(dotColor),
                                    )
                                },
                                label = { Text("+ $tag") },
                            )
                        }
                    }
                }
            }

            HorizontalDivider()

            val dragState = rememberChecklistDragReorderState(
                scopeKey = task.id,
                spacing = 12.dp,
                defaultRowHeightPx = 112f,
            )
            val latestSharedSteps by rememberUpdatedState(checklistItems)

            fun swapSharedStepAtomically(stepId: String, delta: Int): Boolean {
                val current = checklistItems
                val fromIdx = current.indexOfFirst { it.id == stepId }
                val toIdx = fromIdx + delta
                if (fromIdx == -1 || toIdx !in current.indices || fromIdx == toIdx) return false
                isDraggingChecklist = true
                val mutable = current.toMutableList()
                val moved = mutable.removeAt(fromIdx)
                mutable.add(toIdx, moved)
                checklistItems = mutable
                isDirty = true
                draftRevision += 1
                return true
            }

            fun finishSharedStepReorder() {
                val wasDragging = isDraggingChecklist
                isDraggingChecklist = false
                if (wasDragging && isDirty) {
                    scheduleAutoSave(immediate = true)
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text("子步骤 (${checklistItems.size})", style = MaterialTheme.typography.titleSmall)
                if (checklistItems.size > 1) {
                    Text(
                        text = "拖动排序",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.7f),
                    )
                }
            }
            checklistItems.forEachIndexed { idx, item ->
                key(item.id) {
                    val currentKeysProvider = { checklistItems.map { it.id } }
                    val accessibilityActions = buildList {
                        if (idx > 0) {
                            add(
                                CustomAccessibilityAction("上移步骤") {
                                    val moved = swapSharedStepAtomically(item.id, -1)
                                    if (moved) finishSharedStepReorder()
                                    moved
                                },
                            )
                        }
                        if (idx < checklistItems.lastIndex) {
                            add(
                                CustomAccessibilityAction("下移步骤") {
                                    val moved = swapSharedStepAtomically(item.id, +1)
                                    if (moved) finishSharedStepReorder()
                                    moved
                                },
                            )
                        }
                    }
                    ChecklistStepRow(
                        displayName = stepNameDrafts[item.id] ?: item.displayName,
                        isChecked = item.isChecked,
                        rowModifier = Modifier
                            .testTag("shared_checklist_step_${item.id}")
                            .checklistReorderContainer(
                                state = dragState,
                                rowKey = item.id,
                                draggingContainerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                                shadowElevationPx = 8f,
                            )
                            .semantics {
                                if (accessibilityActions.isNotEmpty()) {
                                    customActions = accessibilityActions
                                }
                            }
                            .checklistLongPressReorder(
                                enabled = checklistItems.size > 1,
                                state = dragState,
                                rowKey = item.id,
                                currentKeys = currentKeysProvider,
                                onSwap = ::swapSharedStepAtomically,
                                onDragEnd = ::finishSharedStepReorder,
                            ),
                        inputTestTag = "shared_checklist_title_${item.id}",
                        deleteIconRes = R.drawable.ic_delete,
                        deleteContentDescription = "删除子步骤",
                        onToggle = {
                            val liveIdx = latestSharedSteps.indexOfFirst { it.id == item.id }
                            if (liveIdx == -1) return@ChecklistStepRow
                            checklistItems = checklistItems.toMutableList().apply {
                                set(liveIdx, item.copy(isChecked = !item.isChecked))
                            }
                            markDirtyAndSave(immediate = true)
                        },
                        onValueChange = { nextName ->
                            stepNameDrafts = stepNameDrafts + (item.id to nextName)
                            if (errorMessage != null && nextName.trim().let { it.codePointCount(0, it.length) <= TodoRepository.MAX_TITLE_LENGTH }) {
                                errorMessage = null
                            }
                        },
                        onCommit = {
                            commitSharedStepName(item.id)
                        },
                        onRemove = {
                            stepNameDrafts = stepNameDrafts - item.id
                            checklistItems = checklistItems.filterNot { it.id == item.id }
                            markDirtyAndSave(immediate = true)
                        },
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedTextField(
                    value = newChecklistTitle,
                    onValueChange = { newChecklistTitle = it },
                    label = { Text("新增子步骤") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(
                        onDone = {
                            val trimmed = newChecklistTitle.trim()
                            if (trimmed.isNotEmpty()) {
                                val len = trimmed.codePointCount(0, trimmed.length)
                                if (len > TodoRepository.MAX_TITLE_LENGTH) {
                                    errorMessage = "子步骤最多 ${TodoRepository.MAX_TITLE_LENGTH} 个字符（当前 $len）"
                                } else {
                                    checklistItems = checklistItems + SharedChecklistItem(
                                        id = UUID.randomUUID().toString().lowercase(),
                                        displayName = trimmed,
                                        isChecked = false,
                                    )
                                    newChecklistTitle = ""
                                    markDirtyAndSave(immediate = true)
                                }
                            }
                        },
                    ),
                    modifier = Modifier.weight(1f),
                )
                Button(
                    onClick = {
                        val trimmed = newChecklistTitle.trim()
                        if (trimmed.isNotEmpty()) {
                            val len = trimmed.codePointCount(0, trimmed.length)
                            if (len > TodoRepository.MAX_TITLE_LENGTH) {
                                errorMessage = "子步骤最多 ${TodoRepository.MAX_TITLE_LENGTH} 个字符（当前 $len）"
                            } else {
                                checklistItems = checklistItems + SharedChecklistItem(
                                    id = UUID.randomUUID().toString().lowercase(),
                                    displayName = trimmed,
                                    isChecked = false,
                                )
                                newChecklistTitle = ""
                                markDirtyAndSave(immediate = true)
                            }
                        }
                    },
                    enabled = newChecklistTitle.trim().isNotEmpty(),
                ) {
                    Text("添加")
                }
            }

            OutlinedTextField(
                value = noteText,
                onValueChange = {
                    noteText = it
                    markDirtyAndSave(immediate = false)
                },
                label = { Text("纯文本备注") },
                minLines = 3,
                modifier = Modifier
                    .fillMaxWidth()
                    .onFocusChanged { focusState ->
                        if (hadNoteFocus && !focusState.isFocused && isDirty) {
                            scheduleAutoSave(immediate = true)
                        }
                        hadNoteFocus = focusState.isFocused
                    },
            )

            Text("参考链接（HTTP/HTTPS）", style = MaterialTheme.typography.titleSmall)
            linkedResources.forEach { link ->
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(link.displayName ?: link.webUrl, style = MaterialTheme.typography.bodyMedium)
                        Text(link.webUrl, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    link.safeHttpUrl?.let { safeUrl ->
                        IconButton(onClick = {
                            runCatching {
                                context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(safeUrl)))
                            }
                        }) {
                            Icon(painterResource(R.drawable.ic_link), contentDescription = "打开链接")
                        }
                    }
                    IconButton(onClick = {
                        linkedResources = linkedResources.filterNot { it.stableKey == link.stableKey }
                        markDirtyAndSave(immediate = true)
                    }) {
                        Icon(painterResource(R.drawable.ic_delete), contentDescription = "移除链接")
                    }
                }
            }

            OutlinedTextField(
                value = newLinkUrl,
                onValueChange = { newLinkUrl = it },
                label = { Text("链接地址 (https://...)") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(
                    value = newLinkLabel,
                    onValueChange = { newLinkLabel = it },
                    label = { Text("名称（可选）") },
                    singleLine = true,
                    modifier = Modifier.weight(1f),
                )
                Button(
                    onClick = {
                        val safe = safeSharedHttpUrl(newLinkUrl) ?: return@Button
                        linkedResources = linkedResources + SharedLinkedResource(
                            id = UUID.randomUUID().toString().lowercase(),
                            webUrl = safe,
                            displayName = newLinkLabel.trim().takeIf { it.isNotEmpty() }?.take(300),
                        )
                        newLinkUrl = ""
                        newLinkLabel = ""
                        markDirtyAndSave(immediate = true)
                    },
                    enabled = safeSharedHttpUrl(newLinkUrl) != null,
                ) {
                    Text("添加")
                }
            }

            if (canDelete) {
                Spacer(Modifier.height(6.dp))
                OutlinedButton(
                    onClick = { showDeleteConfirm = true },
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !isSaving,
                ) {
                    Text("删除此共享待办")
                }
            }
        }
    }

    if (showDeleteConfirm) {
        AlertDialog(
            onDismissRequest = { showDeleteConfirm = false },
            title = { Text("确认删除？") },
            text = { Text("此操作会从共享清单中移除该待办，所有成员都将同步看到删除。") },
            confirmButton = {
                TextButton(onClick = {
                    showDeleteConfirm = false
                    performDeleteTask()
                }) {
                    Text("删除", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { showDeleteConfirm = false }) { Text("取消") }
            },
        )
    }
}

private fun memberDisplayName(member: SharedListMember): String {
    val name = member.displayName?.trim()?.takeIf { it.isNotEmpty() }
    return name ?: member.uid.take(8)
}
