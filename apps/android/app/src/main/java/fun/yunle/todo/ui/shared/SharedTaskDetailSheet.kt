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
import `fun`.yunle.todo.data.model.TodoTagHelper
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
import kotlinx.coroutines.launch
import java.time.ZoneId
import java.util.UUID

private data class SharedTaskDraftValues(
    val title: String,
    val completed: Boolean,
    val importance: String,
    val dueDateKey: String,
    val assigneeUid: String,
    val noteText: String,
    val checklistItems: List<SharedChecklistItem>,
    val linkedResources: List<SharedLinkedResource>,
    val tags: List<String>,
    val newTagText: String,
    val tagsDirty: Boolean,
)

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun SharedTaskDetailSheet(
    listId: String,
    task: SharedTaskRecord,
    snapshot: SharedListSnapshot,
    sharedState: SharedListsUiState,
    repository: SharedListsRepository,
    availableTags: List<String> = emptyList(),
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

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
    var linkedResources by remember(task.id) { mutableStateOf(initialVal?.linkedResources.orEmpty()) }
    var tags by remember(task.id) {
        mutableStateOf(TodoTagHelper.readTaskTags(initialVal?.tags.orEmpty()))
    }
    var tagsDirty by remember(task.id) { mutableStateOf(false) }

    var draftBaseVersion by remember(task.id) { mutableIntStateOf(task.version) }
    var isDirty by remember(task.id) { mutableStateOf(false) }

    var newTagText by remember(task.id) { mutableStateOf("") }
    var newChecklistTitle by remember { mutableStateOf("") }
    var newLinkUrl by remember { mutableStateOf("") }
    var newLinkLabel by remember { mutableStateOf("") }
    var showAssigneeMenu by remember { mutableStateOf(false) }
    var showDeleteConfirm by remember { mutableStateOf(false) }
    var isSaving by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }

    fun currentDraft() = SharedTaskDraftValues(
        title = title,
        completed = completed,
        importance = importance,
        dueDateKey = dueDateKey,
        assigneeUid = assigneeUid,
        noteText = noteText,
        checklistItems = checklistItems,
        linkedResources = linkedResources,
        tags = tags,
        newTagText = newTagText,
        tagsDirty = tagsDirty,
    )

    fun syncFromServerTask(server: SharedTaskRecord) {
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
        linkedResources = v?.linkedResources.orEmpty()
        tags = TodoTagHelper.readTaskTags(v?.tags.orEmpty())
        tagsDirty = false
        newTagText = ""
        draftBaseVersion = server.version
        isDirty = false
    }

    LaunchedEffect(task) {
        if (!isDirty) {
            syncFromServerTask(task)
        }
    }

    val activeMembers = remember(snapshot.members) { snapshot.members.filter { it.active } }
    val conflict = sharedState.conflictState?.takeIf { it.listId == listId && it.taskId == task.id }
    val canDelete = snapshot.list.canDeleteTask(task, sharedState.activeUid)

    fun submitSave() {
        val trimmedTitle = title.trim()
        if (trimmedTitle.isEmpty()) {
            errorMessage = "待办标题不能为空"
            return
        }
        if (trimmedTitle.contains('\u0000') || noteText.contains('\u0000')) {
            errorMessage = "内容包含非法空字符"
            return
        }
        val trimmedDue = dueDateKey.trim()
        if (trimmedDue.isNotEmpty() && !Regex("^\\d{4}-\\d{2}-\\d{2}$").matches(trimmedDue)) {
            errorMessage = "截止日期请使用 YYYY-MM-DD 格式"
            return
        }

        val submittedSnapshot = currentDraft()
        val pendingTagRaw = newTagText.trim()
        val effectiveTags: List<String>
        val effectiveTagsDirty: Boolean
        if (pendingTagRaw.isNotEmpty()) {
            if (pendingTagRaw.contains('\u0000') || TodoTagHelper.hasUnpairedSurrogate(pendingTagRaw)) {
                errorMessage = "标签包含无效字符"
                return
            }
            val merged = TodoTagHelper.mergeNewTag(tags, pendingTagRaw)
            if (merged.error != null) {
                errorMessage = merged.error
                return
            }
            effectiveTags = merged.next
            effectiveTagsDirty = tagsDirty || effectiveTags != tags
        } else {
            effectiveTags = tags
            effectiveTagsDirty = tagsDirty
        }
        val cleanedNote = noteText.trim()
        val cleanedChecklist = checklistItems.mapNotNull { item ->
            val name = item.displayName.trim()
            if (name.isEmpty()) return@mapNotNull null
            SharedChecklistItem(
                id = item.id.trim().ifEmpty { UUID.randomUUID().toString().lowercase() },
                displayName = name.take(500),
                isChecked = item.isChecked,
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
            errorMessage = "待办内容超过 32 KB 单条限制，请精简备注或子步骤"
            return
        }

        scope.launch {
            isSaving = true
            errorMessage = null
            try {
                val outcome = repository.mutateTask(
                    listId = listId,
                    taskId = task.id,
                    expectedVersion = draftBaseVersion,
                    value = value,
                )
                val saved = outcome.task
                if (saved != null) {
                    draftBaseVersion = saved.version
                    if (currentDraft() == submittedSnapshot) {
                        syncFromServerTask(saved)
                        onDismiss()
                    } else {
                        isDirty = true
                    }
                } else {
                    onDismiss()
                }
            } catch (e: Exception) {
                errorMessage = e.message ?: "保存失败"
            } finally {
                isSaving = false
            }
        }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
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
                Text("共享待办详情", style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.SemiBold))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(onClick = onDismiss) { Text("取消") }
                    Button(onClick = { submitSave() }, enabled = !isSaving && title.trim().isNotEmpty()) {
                        Text(if (isSaving) "保存中…" else "保存")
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
                                conflict.serverTask?.let(::syncFromServerTask)
                                repository.clearConflict()
                            }) {
                                Text("采用最新版本")
                            }
                            Button(onClick = {
                                conflict.serverTask?.let { draftBaseVersion = it.version }
                                repository.clearConflict()
                                submitSave()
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
                Switch(checked = completed, onCheckedChange = { completed = it; didEditStatus = true; isDirty = true })
            }

            OutlinedTextField(
                value = title,
                onValueChange = { title = it; isDirty = true },
                label = { Text("待办标题") },
                modifier = Modifier.fillMaxWidth(),
            )

            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf("low" to "低", "normal" to "普通", "high" to "重要").forEach { (key, label) ->
                    FilterChip(
                        selected = importance == key,
                        onClick = { importance = key; isDirty = true },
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
                            isDirty = true
                            showAssigneeMenu = false
                        },
                    )
                    activeMembers.forEach { member ->
                        DropdownMenuItem(
                            text = { Text(memberDisplayName(member)) },
                            onClick = {
                                assigneeUid = member.uid
                                isDirty = true
                                showAssigneeMenu = false
                            },
                        )
                    }
                }
            }

            OutlinedTextField(
                value = dueDateKey,
                onValueChange = { dueDateKey = it; didEditDueDate = true; isDirty = true },
                label = { Text("截止日期 (YYYY-MM-DD，留空清除)") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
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
                                isDirty = true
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
                            if (merged.next != tags) {
                                tags = merged.next
                                tagsDirty = true
                                isDirty = true
                            }
                            if (!fromSuggestion) {
                                newTagText = ""
                            }
                            errorMessage = null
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
                val mutable = current.toMutableList()
                val moved = mutable.removeAt(fromIdx)
                mutable.add(toIdx, moved)
                checklistItems = mutable
                isDirty = true
                return true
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
                                    swapSharedStepAtomically(item.id, -1)
                                },
                            )
                        }
                        if (idx < checklistItems.lastIndex) {
                            add(
                                CustomAccessibilityAction("下移步骤") {
                                    swapSharedStepAtomically(item.id, +1)
                                },
                            )
                        }
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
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
                            ),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        if (checklistItems.size > 1) {
                            Box(
                                modifier = Modifier
                                    .size(28.dp)
                                    .testTag("shared_checklist_drag_${item.id}")
                                    .checklistHandleReorder(
                                        enabled = true,
                                        state = dragState,
                                        rowKey = item.id,
                                        currentKeys = currentKeysProvider,
                                        onSwap = ::swapSharedStepAtomically,
                                    ),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    painter = painterResource(R.drawable.ic_drag_handle),
                                    contentDescription = "拖动调整步骤顺序",
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.65f),
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        }
                        IconButton(onClick = {
                            val liveIdx = latestSharedSteps.indexOfFirst { it.id == item.id }
                            if (liveIdx == -1) return@IconButton
                            checklistItems = checklistItems.toMutableList().apply {
                                set(liveIdx, item.copy(isChecked = !item.isChecked))
                            }
                            isDirty = true
                        }) {
                            Icon(
                                painter = painterResource(
                                    if (item.isChecked) R.drawable.ic_checkbox_checked else R.drawable.ic_checkbox_unchecked,
                                ),
                                contentDescription = null,
                            )
                        }
                        OutlinedTextField(
                            value = item.displayName,
                            onValueChange = { nextName ->
                                val liveIdx = latestSharedSteps.indexOfFirst { it.id == item.id }
                                if (liveIdx == -1) return@OutlinedTextField
                                checklistItems = checklistItems.toMutableList().apply {
                                    set(liveIdx, item.copy(displayName = nextName))
                                }
                                isDirty = true
                            },
                            singleLine = true,
                            modifier = Modifier.weight(1f),
                        )
                        IconButton(onClick = {
                            checklistItems = checklistItems.filterNot { it.id == item.id }
                            isDirty = true
                        }) {
                            Icon(painterResource(R.drawable.ic_delete), contentDescription = "删除子步骤")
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
                    value = newChecklistTitle,
                    onValueChange = { newChecklistTitle = it },
                    label = { Text("新增子步骤") },
                    singleLine = true,
                    modifier = Modifier.weight(1f),
                )
                Button(
                    onClick = {
                        val trimmed = newChecklistTitle.trim()
                        if (trimmed.isNotEmpty()) {
                            checklistItems = checklistItems + SharedChecklistItem(
                                id = UUID.randomUUID().toString().lowercase(),
                                displayName = trimmed.take(500),
                                isChecked = false,
                            )
                            newChecklistTitle = ""
                            isDirty = true
                        }
                    },
                    enabled = newChecklistTitle.trim().isNotEmpty(),
                ) {
                    Text("添加")
                }
            }

            OutlinedTextField(
                value = noteText,
                onValueChange = { noteText = it; isDirty = true },
                label = { Text("纯文本备注") },
                minLines = 3,
                modifier = Modifier.fillMaxWidth(),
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
                        isDirty = true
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
                        isDirty = true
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
                    scope.launch {
                        isSaving = true
                        try {
                            repository.mutateTask(
                                listId = listId,
                                taskId = task.id,
                                expectedVersion = draftBaseVersion,
                                value = null,
                            )
                            onDismiss()
                        } catch (e: Exception) {
                            errorMessage = e.message ?: "删除失败"
                        } finally {
                            isSaving = false
                        }
                    }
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
