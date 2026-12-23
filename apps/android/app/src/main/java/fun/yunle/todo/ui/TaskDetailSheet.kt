package `fun`.yunle.todo.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TimePicker
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import `fun`.yunle.todo.R
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.model.CompletedCleanupTimestampHelper
import `fun`.yunle.todo.data.model.OptionalPatch
import `fun`.yunle.todo.data.model.TodoTagHelper
import `fun`.yunle.todo.data.model.TodoChecklistChange
import `fun`.yunle.todo.data.model.TodoChecklistItem
import `fun`.yunle.todo.data.model.TodoCloudAttachment
import `fun`.yunle.todo.data.model.TodoCustomRecurrenceEndMode
import `fun`.yunle.todo.data.model.TodoCustomRecurrenceUnit
import `fun`.yunle.todo.data.model.TodoDateTime
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.TodoRecurrence
import `fun`.yunle.todo.data.model.TodoRecurrenceEngine
import `fun`.yunle.todo.data.model.TodoRecurrencePreset
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.data.sync.TodoAttachmentImageInspector
import `fun`.yunle.todo.data.sync.TodoAttachmentManager
import `fun`.yunle.todo.data.sync.TodoAttachmentUiState
import `fun`.yunle.todo.ui.theme.ImportantAmber
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.net.URI
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.UUID

private fun formatDetailTimestamp(iso: String?): String? {
    val millis = CompletedCleanupTimestampHelper.parseEpochMillis(iso) ?: return null
    val zone = ZoneId.systemDefault()
    val dateTime = Instant.ofEpochMilli(millis).atZone(zone)
    val sameYear = dateTime.year == ZonedDateTime.now(zone).year
    val pattern = if (sameYear) "M月d日 HH:mm" else "yyyy年M月d日 HH:mm"
    return dateTime.format(DateTimeFormatter.ofPattern(pattern, Locale.SIMPLIFIED_CHINESE))
}

internal data class ChecklistDraftRow(
    val key: String,
    val item: TodoChecklistItem,
)

internal data class TaskDetailDraft(
    val title: String,
    val completed: Boolean,
    val important: Boolean,
    val selectedListId: String?,
    val selectedDueDate: String?,
    val reminderDateTime: TodoDateTime?,
    val isReminderOn: Boolean,
    val recurrence: TodoRecurrence?,
    val myDayDate: String?,
    val tags: List<String> = emptyList(),
    val noteText: String,
    val checklistRows: List<ChecklistDraftRow>,
    val checklistBaseItems: List<TodoChecklistItem> = emptyList(),
    val pendingChecklistChanges: List<TodoChecklistChange> = emptyList(),
    val checklistFullArrayDirty: Boolean = false,
    val newStepText: String = "",
    val newTagText: String = "",
    val titleDirty: Boolean = false,
    val completedDirty: Boolean = false,
    val importantDirty: Boolean = false,
    val listDirty: Boolean = false,
    val dueDateDirty: Boolean = false,
    val reminderDirty: Boolean = false,
    val recurrenceDirty: Boolean = false,
    val myDayDirty: Boolean = false,
    val tagsDirty: Boolean = false,
    val noteDirty: Boolean = false,
) {
    val checklistItems: List<TodoChecklistItem> get() = checklistRows.map { it.item }
    val checklistDirty: Boolean get() = checklistFullArrayDirty || pendingChecklistChanges.isNotEmpty()

    companion object {
        fun uniqueRawId(rows: List<ChecklistDraftRow>, index: Int): String? {
            val rawId = rows.getOrNull(index)?.item?.id ?: return null
            if (rawId.isEmpty()) return null
            return if (rows.count { it.item.id == rawId } == 1) rawId else null
        }

        fun allUniqueRawIds(rows: List<ChecklistDraftRow>): List<String>? {
            val seen = HashSet<String>()
            val ids = ArrayList<String>(rows.size)
            for (row in rows) {
                val rawId = row.item.id
                if (rawId.isNullOrEmpty() || !seen.add(rawId)) return null
                ids.add(rawId)
            }
            return ids
        }

        fun buildDraftRows(
            items: List<TodoChecklistItem>,
            preserving: List<ChecklistDraftRow> = emptyList(),
        ): List<ChecklistDraftRow> {
            val seen = HashSet<String>()
            return items.mapIndexed { index, item ->
                val explicit = item.id?.takeIf { it.isNotEmpty() }
                val key = when {
                    explicit != null && seen.add(explicit) -> explicit
                    index < preserving.size &&
                        preserving[index].item.id.isNullOrEmpty() &&
                        seen.add(preserving[index].key) -> preserving[index].key
                    else -> {
                        var generated = "step-${UUID.randomUUID().toString().lowercase()}"
                        while (!seen.add(generated)) {
                            generated = "step-${UUID.randomUUID().toString().lowercase()}"
                        }
                        generated
                    }
                }
                ChecklistDraftRow(key = key, item = item)
            }
        }

        fun fromTask(task: TodoTaskItem): TaskDetailDraft = TaskDetailDraft(
            title = task.value.title,
            completed = task.value.isCompleted,
            important = task.value.isImportant,
            selectedListId = task.value.listId,
            selectedDueDate = task.value.dueDateKey,
            reminderDateTime = task.value.reminderDateTime,
            isReminderOn = task.value.isReminderOn,
            recurrence = task.value.recurrence,
            myDayDate = task.value.myDayDate,
            tags = TodoTagHelper.readTaskTags(task.value.tags),
            noteText = TodoJson.extractPlainTextNote(task.value.body),
            checklistRows = buildDraftRows(task.value.checklistItems),
            checklistBaseItems = task.value.checklistItems,
        )
    }

    fun reconcile(task: TodoTaskItem): TaskDetailDraft {
        val nextRows = if (checklistFullArrayDirty) {
            val baseIds = checklistBaseItems.mapNotNull { it.id?.takeIf { id -> id.isNotEmpty() } }.toSet()
            val existingIds = checklistRows.mapNotNull { it.item.id?.takeIf { id -> id.isNotEmpty() } }.toSet()
            val newlyAdded = task.value.checklistItems.filter { item ->
                val rawId = item.id
                !rawId.isNullOrEmpty() && rawId !in baseIds && rawId !in existingIds
            }
            if (newlyAdded.isNotEmpty()) {
                checklistRows + buildDraftRows(newlyAdded, preserving = emptyList())
            } else {
                checklistRows
            }
        } else {
            val merged = TodoRepository.applyChecklistChanges(pendingChecklistChanges, task.value.checklistItems)
            buildDraftRows(merged, preserving = checklistRows)
        }
        return copy(
            title = if (titleDirty) title else task.value.title,
            completed = if (completedDirty) completed else task.value.isCompleted,
            important = if (importantDirty) important else task.value.isImportant,
            selectedListId = if (listDirty) selectedListId else task.value.listId,
            selectedDueDate = if (dueDateDirty) selectedDueDate else task.value.dueDateKey,
            reminderDateTime = if (reminderDirty) reminderDateTime else task.value.reminderDateTime,
            isReminderOn = if (reminderDirty) isReminderOn else task.value.isReminderOn,
            recurrence = if (recurrenceDirty) recurrence else task.value.recurrence,
            myDayDate = if (myDayDirty) myDayDate else task.value.myDayDate,
            tags = if (tagsDirty) tags else TodoTagHelper.readTaskTags(task.value.tags),
            noteText = if (noteDirty) noteText else TodoJson.extractPlainTextNote(task.value.body),
            checklistRows = nextRows,
            checklistBaseItems = task.value.checklistItems,
        )
    }
}

internal object TaskDetailDraftStore {
    private const val MAX_ENTRIES = 12
    private val entries = object : LinkedHashMap<String, TaskDetailDraft>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, TaskDetailDraft>?): Boolean =
            size > MAX_ENTRIES
    }

    @Synchronized
    fun getOrCreate(key: String, task: TodoTaskItem): TaskDetailDraft =
        entries[key] ?: TaskDetailDraft.fromTask(task).also { entries[key] = it }

    @Synchronized
    fun put(key: String, draft: TaskDetailDraft) {
        entries[key] = draft
    }

    @Synchronized
    fun remove(key: String) {
        entries.remove(key)
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun TaskDetailSheet(
    task: TodoTaskItem,
    lists: List<TodoListItem>,
    availableTags: List<String> = emptyList(),
    onDismiss: () -> Unit,
    onSave: (
        title: String?,
        completed: Boolean?,
        important: Boolean?,
        listId: OptionalPatch<String?>,
        dueDateKey: OptionalPatch<String?>,
        reminderDateTime: OptionalPatch<TodoDateTime?>,
        isReminderOn: OptionalPatch<Boolean>,
        recurrence: OptionalPatch<TodoRecurrence?>,
        myDayDate: OptionalPatch<String?>,
        tags: OptionalPatch<List<String>>,
        noteText: OptionalPatch<String?>,
        checklistItems: OptionalPatch<List<TodoChecklistItem>>,
        checklistChanges: List<TodoChecklistChange>,
    ) -> String?,
    onDelete: () -> Unit,
    attachmentManager: TodoAttachmentManager? = null,
    canUploadAttachments: Boolean = false,
    onUploadAttachment: (suspend (bytes: ByteArray, filename: String) -> String?)? = null,
    onDeleteAttachment: (suspend (attachmentId: String) -> String?)? = null,
) {
    val context = LocalContext.current
    val coroutineScope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val draftKey = rememberSaveable(task.id) { UUID.randomUUID().toString() }
    var draft by remember(draftKey) { mutableStateOf(TaskDetailDraftStore.getOrCreate(draftKey, task)) }
    var saveError by remember(draftKey) { mutableStateOf<String?>(null) }
    var attachmentError by remember(draftKey) { mutableStateOf<String?>(null) }
    var isPickingAttachment by remember(draftKey) { mutableStateOf(false) }
    var previewAttachment by remember { mutableStateOf<TodoCloudAttachment?>(null) }
    var pendingDeleteAttachment by remember { mutableStateOf<TodoCloudAttachment?>(null) }
    var showDatePicker by remember { mutableStateOf(false) }
    var showReminderDatePicker by remember { mutableStateOf(false) }
    var pendingReminderDateKey by remember { mutableStateOf<String?>(null) }
    var showReminderTimePicker by remember { mutableStateOf(false) }
    var showDeleteConfirm by remember { mutableStateOf(false) }
    var showCustomRecurrenceEditor by remember { mutableStateOf(false) }
    var customRecurrenceUnit by remember { mutableStateOf(TodoCustomRecurrenceUnit.WEEKLY) }
    var customRecurrenceInterval by remember { mutableStateOf(1) }
    var customRecurrenceDays by remember { mutableStateOf(setOf("monday")) }
    var customRecurrenceEndMode by remember { mutableStateOf(TodoCustomRecurrenceEndMode.NO_END) }
    var customRecurrenceEndDateKey by remember { mutableStateOf(LocalDate.now().plusDays(30).toString()) }
    var customRecurrenceCount by remember { mutableStateOf(5) }
    var showCustomEndDatePicker by remember { mutableStateOf(false) }

    val attachmentUiState by (attachmentManager?.uiState?.collectAsState()
        ?: remember { mutableStateOf(TodoAttachmentUiState()) })
    val normalizedTaskId = remember(task.id) { task.id.lowercase(Locale.US) }
    val isUploadingAttachment = isPickingAttachment || normalizedTaskId in attachmentUiState.uploadingTaskIds
    val attachments = task.value.attachments

    val imagePickerLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickVisualMedia(),
    ) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        val uploadHandler = onUploadAttachment ?: return@rememberLauncherForActivityResult
        attachmentManager?.clearError()
        attachmentError = null
        coroutineScope.launch {
            isPickingAttachment = true
            try {
                val payload = withContext(Dispatchers.IO) {
                    val resolver = context.contentResolver
                    val displayName = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                        if (cursor.moveToFirst()) {
                            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                            if (idx >= 0) cursor.getString(idx) else null
                        } else {
                            null
                        }
                    }?.trim()?.takeIf { it.isNotEmpty() } ?: "image.jpg"
                    val declaredSize = resolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { cursor ->
                        if (cursor.moveToFirst()) {
                            val idx = cursor.getColumnIndex(OpenableColumns.SIZE)
                            if (idx >= 0 && !cursor.isNull(idx)) cursor.getLong(idx) else null
                        } else {
                            null
                        }
                    }
                    if (declaredSize != null && declaredSize > TodoAttachmentImageInspector.MAX_UPLOAD_BYTES) {
                        return@withContext Pair<ByteArray?, String>(null, "图片大小不能超过 10 MiB")
                    }
                    val bytes = resolver.openInputStream(uri)?.use { it.readBytes() }
                        ?: return@withContext Pair<ByteArray?, String>(null, "无法读取所选图片")
                    Pair(bytes, displayName)
                }
                val bytes = payload.first
                if (bytes == null) {
                    attachmentError = payload.second
                    return@launch
                }
                if (bytes.isEmpty() || bytes.size.toLong() > TodoAttachmentImageInspector.MAX_UPLOAD_BYTES) {
                    attachmentError = "图片大小需在 1 B ~ 10 MiB 之间"
                    return@launch
                }
                val err = uploadHandler(bytes, payload.second)
                if (!err.isNullOrBlank()) {
                    attachmentError = err
                }
            } catch (e: Exception) {
                attachmentError = e.message ?: "上传图片失败"
            } finally {
                isPickingAttachment = false
            }
        }
    }

    val notificationPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { }

    fun ensureNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    fun updateDraft(clearError: Boolean = true, transform: (TaskDetailDraft) -> TaskDetailDraft) {
        val next = transform(draft)
        draft = next
        TaskDetailDraftStore.put(draftKey, next)
        if (clearError) {
            saveError = null
        }
    }

    LaunchedEffect(task.id, task.version, task.updatedAt) {
        val reconciled = draft.reconcile(task)
        if (reconciled != draft) {
            draft = reconciled
            TaskDetailDraftStore.put(draftKey, reconciled)
        }
    }

    val title = draft.title
    val completed = draft.completed
    val important = draft.important
    val selectedListId = draft.selectedListId
    val selectedDueDate = draft.selectedDueDate
    val reminderDateTime = draft.reminderDateTime
    val isReminderOn = draft.isReminderOn
    val recurrence = draft.recurrence
    val myDayDate = draft.myDayDate
    val tags = draft.tags
    val newTagText = draft.newTagText
    val noteText = draft.noteText
    val checklistItems = draft.checklistItems
    val newStepText = draft.newStepText

    val todayKey = remember { TodoDateUtils.todayKey() }
    val tomorrowKey = remember { TodoDateUtils.tomorrowKey() }
    val nextMondayKey = remember { TodoDateUtils.nextMondayKey() }
    val isInMyDay = myDayDate == todayKey
    val nowZoned = remember(draftKey) { ZonedDateTime.now() }
    val eveningPreset = remember(draftKey) { TodoDateUtils.nextReminderEveningPreset(nowZoned) }
    val eveningPresetLabel = remember(eveningPreset, todayKey) {
        if (eveningPreset.toLocalDate().toString() == todayKey) "今晚 20:00" else "明晚 20:00"
    }
    val activeReminderLabel = remember(isReminderOn, reminderDateTime) {
        if (isReminderOn) TodoDateUtils.formatReminderDisplay(reminderDateTime) else null
    }

    val trimmedTitle = title.trim()
    val titleLength = trimmedTitle.codePointCount(0, trimmedTitle.length)
    val titleTooLong = titleLength > TodoRepository.MAX_TITLE_LENGTH

    val trimmedStep = newStepText.trim()
    val stepLength = trimmedStep.codePointCount(0, trimmedStep.length)
    val stepTooLong = stepLength > TodoRepository.MAX_TITLE_LENGTH

    val isCustomDate = selectedDueDate != null &&
        selectedDueDate != todayKey &&
        selectedDueDate != tomorrowKey &&
        selectedDueDate != nextMondayKey
    val customDateLabel = remember(selectedDueDate, isCustomDate) {
        if (isCustomDate) {
            TodoDateUtils.formatDueDisplay(selectedDueDate)?.label ?: "选择日期"
        } else {
            "选择日期"
        }
    }

    val safeLinks = remember(task.id, task.version) { task.value.safeLinkedResources }

    fun dismissAndClear() {
        TaskDetailDraftStore.remove(draftKey)
        onDismiss()
    }

    fun deleteAndClear() {
        TaskDetailDraftStore.remove(draftKey)
        onDelete()
    }

    fun addDraftStep() {
        if (trimmedStep.isEmpty() || stepTooLong) return
        val stepId = UUID.randomUUID().toString().lowercase()
        val nextStep = TodoChecklistItem(
            id = stepId,
            displayName = trimmedStep,
            isChecked = false,
        )
        updateDraft { cur ->
            val nextRows = cur.checklistRows + ChecklistDraftRow(key = stepId, item = nextStep)
            cur.copy(
                checklistRows = nextRows,
                pendingChecklistChanges = if (cur.checklistFullArrayDirty) {
                    emptyList()
                } else {
                    cur.pendingChecklistChanges + TodoChecklistChange.Added(nextStep)
                },
                newStepText = "",
            )
        }
    }

    ModalBottomSheet(
        onDismissRequest = ::dismissAndClear,
        sheetState = sheetState,
        containerColor = MaterialTheme.colorScheme.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    IconButton(
                        onClick = {
                            updateDraft { it.copy(completed = !it.completed, completedDirty = true) }
                        },
                    ) {
                        Icon(
                            painter = painterResource(
                                if (completed) R.drawable.ic_checkbox_checked else R.drawable.ic_checkbox_unchecked,
                            ),
                            contentDescription = if (completed) "标记为未完成" else "标记为已完成",
                            tint = Color.Unspecified,
                            modifier = Modifier.size(24.dp),
                        )
                    }
                    Text(
                        text = if (completed) "已完成" else "待办详情",
                        style = MaterialTheme.typography.titleMedium,
                    )
                }

                Row(verticalAlignment = Alignment.CenterVertically) {
                    IconButton(
                        onClick = {
                            updateDraft { it.copy(important = !it.important, importantDirty = true) }
                        },
                    ) {
                        Icon(
                            painter = painterResource(
                                if (important) R.drawable.ic_star else R.drawable.ic_star_outline,
                            ),
                            contentDescription = "重要",
                            tint = if (important) ImportantAmber else MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(22.dp),
                        )
                    }
                    IconButton(onClick = { showDeleteConfirm = true }) {
                        Icon(
                            painter = painterResource(R.drawable.ic_delete),
                            contentDescription = "删除待办",
                            tint = MaterialTheme.colorScheme.error,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                }
            }

            OutlinedTextField(
                value = title,
                onValueChange = { nextTitle ->
                    updateDraft { it.copy(title = nextTitle, titleDirty = true) }
                },
                label = { Text("标题") },
                isError = titleTooLong,
                supportingText = if (titleTooLong) {
                    { Text("标题最多 ${TodoRepository.MAX_TITLE_LENGTH} 个字符（当前 $titleLength）") }
                } else {
                    null
                },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )

            // Steps / Subtasks
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                val checklistRows = draft.checklistRows
                val totalSteps = checklistRows.size
                val doneSteps = checklistRows.count { it.item.isChecked }
                val dragState = rememberChecklistDragReorderState(
                    scopeKey = draftKey,
                    spacing = 0.dp,
                    defaultRowHeightPx = 96f,
                )

                fun recordOrderChangeOrFallback(
                    rows: List<ChecklistDraftRow>,
                    fullDirty: Boolean,
                    pending: List<TodoChecklistChange>,
                ): Pair<List<TodoChecklistChange>, Boolean> {
                    if (fullDirty) return emptyList<TodoChecklistChange>() to true
                    val ids = TaskDetailDraft.allUniqueRawIds(rows)
                    return if (ids != null) {
                        (pending + TodoChecklistChange.Reordered(ids)) to false
                    } else {
                        emptyList<TodoChecklistChange>() to true
                    }
                }

                fun swapStepAtomically(rowKey: String, delta: Int): Boolean {
                    var swapped = false
                    updateDraft { cur ->
                        val rows = cur.checklistRows
                        val fromIdx = rows.indexOfFirst { it.key == rowKey }
                        val toIdx = fromIdx + delta
                        if (fromIdx == -1 || toIdx !in rows.indices || fromIdx == toIdx) {
                            return@updateDraft cur
                        }
                        swapped = true
                        val mutable = rows.toMutableList()
                        val moved = mutable.removeAt(fromIdx)
                        mutable.add(toIdx, moved)
                        val (nextChanges, nextFullDirty) = recordOrderChangeOrFallback(
                            mutable,
                            cur.checklistFullArrayDirty,
                            cur.pendingChecklistChanges,
                        )
                        cur.copy(
                            checklistRows = mutable,
                            pendingChecklistChanges = nextChanges,
                            checklistFullArrayDirty = nextFullDirty,
                        )
                    }
                    return swapped
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = "步骤",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        if (totalSteps > 1) {
                            Text(
                                text = "长按拖动排序",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.7f),
                            )
                        }
                    }
                    if (totalSteps > 0) {
                        Text(
                            text = "$doneSteps/$totalSteps",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.primary,
                        )
                    }
                }

                if (totalSteps > 0) {
                    LinearProgressIndicator(
                        progress = { doneSteps.toFloat() / totalSteps.toFloat() },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(4.dp)
                            .clip(RoundedCornerShape(2.dp)),
                    )

                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(modifier = Modifier.padding(vertical = 4.dp)) {
                            checklistRows.forEachIndexed { index, draftRow ->
                                val rowKey = draftRow.key
                                val step = draftRow.item
                                key(rowKey) {
                                    val isDragging = dragState.isDragging(rowKey)
                                    val currentKeysProvider = { draft.checklistRows.map { it.key } }
                                    fun toggleStep() {
                                        updateDraft { cur ->
                                            val liveIdx = cur.checklistRows.indexOfFirst { it.key == rowKey }
                                            if (liveIdx == -1) return@updateDraft cur
                                            val target = cur.checklistRows[liveIdx].item
                                            val nextChecked = !target.isChecked
                                            val updatedRows = cur.checklistRows.mapIndexed { i, r ->
                                                if (i == liveIdx) r.copy(item = r.item.copy(isChecked = nextChecked)) else r
                                            }
                                            val stepId = TaskDetailDraft.uniqueRawId(cur.checklistRows, liveIdx)
                                            if (stepId != null && !cur.checklistFullArrayDirty) {
                                                cur.copy(
                                                    checklistRows = updatedRows,
                                                    pendingChecklistChanges = cur.pendingChecklistChanges +
                                                        TodoChecklistChange.SetChecked(stepId, nextChecked),
                                                )
                                            } else {
                                                cur.copy(
                                                    checklistRows = updatedRows,
                                                    pendingChecklistChanges = emptyList(),
                                                    checklistFullArrayDirty = true,
                                                )
                                            }
                                        }
                                    }
                                    val accessibilityActions = buildList {
                                        if (index > 0) {
                                            add(
                                                CustomAccessibilityAction("上移步骤") {
                                                    swapStepAtomically(rowKey, -1)
                                                },
                                            )
                                        }
                                        if (index < checklistRows.lastIndex) {
                                            add(
                                                CustomAccessibilityAction("下移步骤") {
                                                    swapStepAtomically(rowKey, +1)
                                                },
                                            )
                                        }
                                    }
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .testTag("checklist_step_row_$rowKey")
                                            .checklistReorderContainer(
                                                state = dragState,
                                                rowKey = rowKey,
                                                draggingContainerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                                                shadowElevationPx = 10f,
                                            )
                                            .semantics {
                                                if (accessibilityActions.isNotEmpty()) {
                                                    customActions = accessibilityActions
                                                }
                                            }
                                            .checklistLongPressReorder(
                                                enabled = totalSteps > 1,
                                                state = dragState,
                                                rowKey = rowKey,
                                                currentKeys = currentKeysProvider,
                                                onSwap = ::swapStepAtomically,
                                            )
                                            .clickable(enabled = !isDragging) { toggleStep() }
                                            .padding(horizontal = 4.dp, vertical = 4.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        if (totalSteps > 1) {
                                            Box(
                                                modifier = Modifier
                                                    .size(28.dp)
                                                    .testTag("checklist_step_drag_$rowKey")
                                                    .checklistHandleReorder(
                                                        enabled = true,
                                                        state = dragState,
                                                        rowKey = rowKey,
                                                        currentKeys = currentKeysProvider,
                                                        onSwap = ::swapStepAtomically,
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
                                        IconButton(
                                            onClick = { toggleStep() },
                                            modifier = Modifier.size(34.dp),
                                        ) {
                                            Icon(
                                                painter = painterResource(
                                                    if (step.isChecked) {
                                                        R.drawable.ic_checkbox_checked
                                                    } else {
                                                        R.drawable.ic_checkbox_unchecked
                                                    },
                                                ),
                                                contentDescription = if (step.isChecked) "取消步骤完成" else "完成步骤",
                                                tint = Color.Unspecified,
                                                modifier = Modifier.size(18.dp),
                                            )
                                        }
                                        Text(
                                            text = step.displayName,
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = if (step.isChecked) {
                                                MaterialTheme.colorScheme.onSurfaceVariant
                                            } else {
                                                MaterialTheme.colorScheme.onSurface
                                            },
                                            textDecoration = if (step.isChecked) {
                                                TextDecoration.LineThrough
                                            } else {
                                                TextDecoration.None
                                            },
                                            modifier = Modifier.weight(1f),
                                        )
                                        IconButton(
                                            onClick = {
                                                updateDraft { cur ->
                                                    val liveIdx = cur.checklistRows.indexOfFirst { it.key == rowKey }
                                                    if (liveIdx == -1) return@updateDraft cur
                                                    val stepId = TaskDetailDraft.uniqueRawId(cur.checklistRows, liveIdx)
                                                    val remaining = cur.checklistRows.filterIndexed { i, _ -> i != liveIdx }
                                                    if (stepId != null && !cur.checklistFullArrayDirty) {
                                                        cur.copy(
                                                            checklistRows = remaining,
                                                            pendingChecklistChanges = cur.pendingChecklistChanges +
                                                                TodoChecklistChange.Removed(stepId),
                                                        )
                                                    } else {
                                                        cur.copy(
                                                            checklistRows = remaining,
                                                            pendingChecklistChanges = emptyList(),
                                                            checklistFullArrayDirty = true,
                                                        )
                                                    }
                                                }
                                            },
                                            modifier = Modifier.size(34.dp),
                                        ) {
                                            Icon(
                                                painter = painterResource(R.drawable.ic_close),
                                                contentDescription = "删除步骤",
                                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                                modifier = Modifier.size(16.dp),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                OutlinedTextField(
                    value = newStepText,
                    onValueChange = { nextStep ->
                        updateDraft { it.copy(newStepText = nextStep) }
                    },
                    placeholder = { Text("添加下一步…") },
                    singleLine = true,
                    isError = stepTooLong,
                    supportingText = if (stepTooLong) {
                        { Text("步骤最多 ${TodoRepository.MAX_TITLE_LENGTH} 个字符") }
                    } else {
                        null
                    },
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { addDraftStep() }),
                    trailingIcon = {
                        IconButton(
                            onClick = { addDraftStep() },
                            enabled = trimmedStep.isNotEmpty() && !stepTooLong,
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.ic_add),
                                contentDescription = "添加步骤",
                                tint = if (trimmedStep.isNotEmpty() && !stepTooLong) {
                                    MaterialTheme.colorScheme.primary
                                } else {
                                    MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f)
                                },
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = "截止日期",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    FilterChip(
                        selected = selectedDueDate == todayKey,
                        onClick = {
                            updateDraft {
                                it.copy(
                                    selectedDueDate = if (it.selectedDueDate == todayKey) null else todayKey,
                                    dueDateDirty = true,
                                )
                            }
                        },
                        label = { Text("今天") },
                    )
                    FilterChip(
                        selected = selectedDueDate == tomorrowKey,
                        onClick = {
                            updateDraft {
                                it.copy(
                                    selectedDueDate = if (it.selectedDueDate == tomorrowKey) null else tomorrowKey,
                                    dueDateDirty = true,
                                )
                            }
                        },
                        label = { Text("明天") },
                    )
                    FilterChip(
                        selected = selectedDueDate == nextMondayKey,
                        onClick = {
                            updateDraft {
                                it.copy(
                                    selectedDueDate = if (it.selectedDueDate == nextMondayKey) null else nextMondayKey,
                                    dueDateDirty = true,
                                )
                            }
                        },
                        label = { Text("下周") },
                    )
                    FilterChip(
                        selected = isCustomDate,
                        onClick = { showDatePicker = true },
                        label = { Text(customDateLabel) },
                        leadingIcon = {
                            Icon(
                                painter = painterResource(R.drawable.ic_calendar),
                                contentDescription = null,
                                modifier = Modifier.size(15.dp),
                            )
                        },
                    )
                    FilterChip(
                        selected = selectedDueDate == null,
                        onClick = {
                            updateDraft { it.copy(selectedDueDate = null, dueDateDirty = true) }
                        },
                        label = { Text("无截止") },
                    )
                }
            }

            // My Day toggle
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "我的一天",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                FilterChip(
                    selected = isInMyDay,
                    onClick = {
                        updateDraft {
                            it.copy(
                                myDayDate = if (it.myDayDate == todayKey) null else todayKey,
                                myDayDirty = true,
                            )
                        }
                    },
                    label = { Text(if (isInMyDay) "已加入我的一天" else "加入我的一天") },
                    leadingIcon = {
                        Icon(
                            painter = painterResource(R.drawable.ic_today),
                            contentDescription = null,
                            modifier = Modifier.size(15.dp),
                        )
                    },
                )
            }

            // Reminder section
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "提醒",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    if (activeReminderLabel != null) {
                        Text(
                            text = activeReminderLabel,
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.primary,
                        )
                    }
                }
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    FilterChip(
                        selected = false,
                        onClick = {
                            ensureNotificationPermissionIfNeeded()
                            val next = TodoDateUtils.encodeLocalReminderDateTime(ZonedDateTime.now().plusHours(1))
                            updateDraft {
                                it.copy(
                                    reminderDateTime = next,
                                    isReminderOn = true,
                                    reminderDirty = true,
                                )
                            }
                        },
                        label = { Text("1 小时后") },
                    )
                    FilterChip(
                        selected = false,
                        onClick = {
                            ensureNotificationPermissionIfNeeded()
                            val preset = TodoDateUtils.nextReminderEveningPreset(ZonedDateTime.now())
                            val next = TodoDateUtils.encodeLocalReminderDateTime(preset)
                            updateDraft {
                                it.copy(
                                    reminderDateTime = next,
                                    isReminderOn = true,
                                    reminderDirty = true,
                                )
                            }
                        },
                        label = { Text(eveningPresetLabel) },
                    )
                    FilterChip(
                        selected = false,
                        onClick = {
                            ensureNotificationPermissionIfNeeded()
                            val tomorrowMorning = LocalDate.now().plusDays(1)
                                .atTime(LocalTime.of(9, 0))
                                .atZone(ZoneId.systemDefault())
                            val next = TodoDateUtils.encodeLocalReminderDateTime(tomorrowMorning)
                            updateDraft {
                                it.copy(
                                    reminderDateTime = next,
                                    isReminderOn = true,
                                    reminderDirty = true,
                                )
                            }
                        },
                        label = { Text("明天 09:00") },
                    )
                    FilterChip(
                        selected = isReminderOn && activeReminderLabel != null,
                        onClick = {
                            ensureNotificationPermissionIfNeeded()
                            showReminderDatePicker = true
                        },
                        label = { Text("自选时间") },
                    )
                    if (isReminderOn || reminderDateTime != null) {
                        FilterChip(
                            selected = false,
                            onClick = {
                                updateDraft {
                                    it.copy(
                                        reminderDateTime = null,
                                        isReminderOn = false,
                                        reminderDirty = true,
                                    )
                                }
                            },
                            label = { Text("清除") },
                        )
                    }
                }
            }

            // Recurrence section
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                val activePreset = recurrence?.preset ?: TodoRecurrencePreset.NONE
                val isCustomRule = recurrence != null && activePreset == TodoRecurrencePreset.NONE
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "重复",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    if (recurrence != null) {
                        Text(
                            text = recurrence.displayLabel,
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.primary,
                        )
                    }
                }
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (isCustomRule) {
                        FilterChip(
                            selected = true,
                            onClick = {},
                            label = { Text("自定义：${recurrence?.displayLabel.orEmpty()}") },
                        )
                    }
                    TodoRecurrencePreset.entries.forEach { preset ->
                        val isSelected = if (isCustomRule) {
                            false
                        } else {
                            (recurrence == null && preset == TodoRecurrencePreset.NONE) ||
                                activePreset == preset
                        }
                        FilterChip(
                            selected = isSelected,
                            onClick = {
                                showCustomRecurrenceEditor = false
                                val nextRecurrence = TodoRecurrenceEngine.buildRecurrence(
                                    preset = preset,
                                    baseDateKey = selectedDueDate,
                                )
                                updateDraft {
                                    it.copy(
                                        recurrence = nextRecurrence,
                                        selectedDueDate = if (nextRecurrence != null && it.selectedDueDate == null) {
                                            todayKey
                                        } else {
                                            it.selectedDueDate
                                        },
                                        dueDateDirty = it.dueDateDirty || (nextRecurrence != null && it.selectedDueDate == null),
                                        recurrenceDirty = true,
                                    )
                                }
                            },
                            label = { Text(preset.label) },
                        )
                    }
                    FilterChip(
                        selected = showCustomRecurrenceEditor || isCustomRule,
                        onClick = {
                            if (showCustomRecurrenceEditor) {
                                showCustomRecurrenceEditor = false
                            } else {
                                val pType = recurrence?.pattern?.type?.lowercase().orEmpty()
                                customRecurrenceUnit = when (pType) {
                                    "daily" -> TodoCustomRecurrenceUnit.DAILY
                                    "absolutemonthly", "relativemonthly" -> TodoCustomRecurrenceUnit.MONTHLY
                                    "absoluteyearly", "relativeyearly" -> TodoCustomRecurrenceUnit.YEARLY
                                    else -> TodoCustomRecurrenceUnit.WEEKLY
                                }
                                customRecurrenceInterval = (recurrence?.pattern?.interval ?: 1).coerceIn(1, 99)
                                val existingDays = recurrence?.pattern?.daysOfWeek
                                    ?.map { it.trim().lowercase() }
                                    ?.filter { it.isNotEmpty() }
                                    ?.toSet()
                                    .orEmpty()
                                customRecurrenceDays = existingDays.ifEmpty {
                                    val anchorDate = selectedDueDate?.let { runCatching { LocalDate.parse(it) }.getOrNull() }
                                        ?: LocalDate.now()
                                    val dayName = when (anchorDate.dayOfWeek) {
                                        java.time.DayOfWeek.SUNDAY -> "sunday"
                                        java.time.DayOfWeek.MONDAY -> "monday"
                                        java.time.DayOfWeek.TUESDAY -> "tuesday"
                                        java.time.DayOfWeek.WEDNESDAY -> "wednesday"
                                        java.time.DayOfWeek.THURSDAY -> "thursday"
                                        java.time.DayOfWeek.FRIDAY -> "friday"
                                        java.time.DayOfWeek.SATURDAY -> "saturday"
                                    }
                                    setOf(dayName)
                                }
                                val rType = recurrence?.range?.type?.lowercase().orEmpty()
                                when {
                                    rType == "enddate" && !recurrence?.range?.endDate.isNullOrBlank() -> {
                                        customRecurrenceEndMode = TodoCustomRecurrenceEndMode.END_DATE
                                        customRecurrenceEndDateKey = recurrence?.range?.endDate.orEmpty()
                                    }
                                    rType == "numbered" && recurrence?.range?.numberOfOccurrences != null -> {
                                        customRecurrenceEndMode = TodoCustomRecurrenceEndMode.NUMBERED
                                        customRecurrenceCount = (recurrence?.range?.numberOfOccurrences ?: 5).coerceIn(1, 999)
                                    }
                                    else -> {
                                        customRecurrenceEndMode = TodoCustomRecurrenceEndMode.NO_END
                                        customRecurrenceEndDateKey = LocalDate.now().plusDays(30).toString()
                                        customRecurrenceCount = 5
                                    }
                                }
                                showCustomRecurrenceEditor = true
                            }
                        },
                        label = { Text(if (showCustomRecurrenceEditor) "收起自定义" else "自定义…") },
                    )
                }

                if (showCustomRecurrenceEditor) {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.35f),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier.padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = "每 $customRecurrenceInterval ${customRecurrenceUnit.label}",
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                    TextButton(
                                        enabled = customRecurrenceInterval > 1,
                                        onClick = { customRecurrenceInterval = (customRecurrenceInterval - 1).coerceAtLeast(1) },
                                    ) { Text("-1") }
                                    TextButton(
                                        enabled = customRecurrenceInterval < 99,
                                        onClick = { customRecurrenceInterval = (customRecurrenceInterval + 1).coerceAtMost(99) },
                                    ) { Text("+1") }
                                }
                            }

                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                TodoCustomRecurrenceUnit.entries.forEach { unitOpt ->
                                    FilterChip(
                                        selected = customRecurrenceUnit == unitOpt,
                                        onClick = { customRecurrenceUnit = unitOpt },
                                        label = { Text(unitOpt.label) },
                                    )
                                }
                            }

                            if (customRecurrenceUnit == TodoCustomRecurrenceUnit.WEEKLY) {
                                val weekdays = listOf(
                                    "monday" to "一",
                                    "tuesday" to "二",
                                    "wednesday" to "三",
                                    "thursday" to "四",
                                    "friday" to "五",
                                    "saturday" to "六",
                                    "sunday" to "日",
                                )
                                FlowRow(
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    verticalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    weekdays.forEach { (key, label) ->
                                        val checked = key in customRecurrenceDays
                                        FilterChip(
                                            selected = checked,
                                            onClick = {
                                                customRecurrenceDays = if (checked) {
                                                    if (customRecurrenceDays.size > 1) customRecurrenceDays - key else customRecurrenceDays
                                                } else {
                                                    customRecurrenceDays + key
                                                }
                                            },
                                            label = { Text(label) },
                                        )
                                    }
                                }
                            }

                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                TodoCustomRecurrenceEndMode.entries.forEach { modeOpt ->
                                    FilterChip(
                                        selected = customRecurrenceEndMode == modeOpt,
                                        onClick = { customRecurrenceEndMode = modeOpt },
                                        label = { Text(modeOpt.label) },
                                    )
                                }
                            }

                            if (customRecurrenceEndMode == TodoCustomRecurrenceEndMode.END_DATE) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        text = "结束日期：$customRecurrenceEndDateKey",
                                        style = MaterialTheme.typography.bodySmall,
                                    )
                                    TextButton(onClick = { showCustomEndDatePicker = true }) {
                                        Text("选择日期")
                                    }
                                }
                            } else if (customRecurrenceEndMode == TodoCustomRecurrenceEndMode.NUMBERED) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text(
                                        text = "共 $customRecurrenceCount 次",
                                        style = MaterialTheme.typography.bodySmall,
                                    )
                                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                        TextButton(
                                            enabled = customRecurrenceCount > 1,
                                            onClick = { customRecurrenceCount = (customRecurrenceCount - 1).coerceAtLeast(1) },
                                        ) { Text("-1") }
                                        TextButton(
                                            enabled = customRecurrenceCount < 999,
                                            onClick = { customRecurrenceCount = (customRecurrenceCount + 1).coerceAtMost(999) },
                                        ) { Text("+1") }
                                    }
                                }
                            }

                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.End,
                            ) {
                                TextButton(onClick = { showCustomRecurrenceEditor = false }) {
                                    Text("取消")
                                }
                                Button(
                                    onClick = {
                                        val effectiveDue = selectedDueDate ?: todayKey
                                        val built = TodoRecurrenceEngine.buildCustomRecurrence(
                                            unit = customRecurrenceUnit,
                                            interval = customRecurrenceInterval,
                                            daysOfWeek = customRecurrenceDays.toList(),
                                            endMode = customRecurrenceEndMode,
                                            endDateKey = customRecurrenceEndDateKey,
                                            numberOfOccurrences = customRecurrenceCount,
                                            baseDateKey = effectiveDue,
                                            existing = recurrence,
                                        )
                                        updateDraft {
                                            it.copy(
                                                recurrence = built,
                                                selectedDueDate = it.selectedDueDate ?: effectiveDue,
                                                dueDateDirty = it.dueDateDirty || it.selectedDueDate == null,
                                                recurrenceDirty = true,
                                            )
                                        }
                                        showCustomRecurrenceEditor = false
                                    },
                                ) {
                                    Text("应用规则")
                                }
                            }
                        }
                    }
                }
            }

            if (lists.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "所属清单",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        FilterChip(
                            selected = selectedListId == null,
                            onClick = { updateDraft { it.copy(selectedListId = null, listDirty = true) } },
                            label = { Text("收集箱") },
                        )
                        lists.forEach { list ->
                            FilterChip(
                                selected = selectedListId == list.id,
                                onClick = { updateDraft { it.copy(selectedListId = list.id, listDirty = true) } },
                                label = { Text(list.value.title) },
                            )
                        }
                    }
                }
            }

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "标签 (${tags.size}/${TodoTagHelper.MAX_COUNT})",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                if (tags.isNotEmpty()) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        tags.forEach { tag ->
                            val key = TodoTagHelper.tagKey(tag)
                            EditableTagChip(tag) {
                                val next = tags.filter { TodoTagHelper.tagKey(it) != key }
                                updateDraft { it.copy(tags = next, tagsDirty = true) }
                            }
                        }
                    }
                }

                val addDraftTag: (String, Boolean) -> Unit = { raw, fromSuggestion ->
                    if (raw.contains('\u0000') || TodoTagHelper.hasUnpairedSurrogate(raw)) {
                        saveError = "标签包含无效字符"
                    } else {
                        val merged = TodoTagHelper.mergeNewTag(tags, raw)
                        if (merged.error != null) {
                            saveError = merged.error
                        } else {
                            updateDraft {
                                it.copy(
                                    tags = merged.next,
                                    newTagText = if (fromSuggestion) it.newTagText else "",
                                    tagsDirty = it.tagsDirty || merged.next != tags,
                                )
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
                        onValueChange = { raw ->
                            updateDraft { it.copy(newTagText = raw) }
                        },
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
                                if (newTagText.isNotBlank()) addDraftTag(newTagText, false)
                            },
                        ),
                        modifier = Modifier.weight(1f),
                    )
                    if (newTagText.isNotBlank() && tags.size < TodoTagHelper.MAX_COUNT) {
                        TextButton(onClick = { addDraftTag(newTagText, false) }) {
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
                                onClick = { addDraftTag(tag, true) },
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

            OutlinedTextField(
                value = noteText,
                onValueChange = { nextNote ->
                    updateDraft { it.copy(noteText = nextNote, noteDirty = true) }
                },
                label = { Text("备注") },
                minLines = 3,
                maxLines = 6,
                modifier = Modifier.fillMaxWidth(),
            )

            if (attachments.isNotEmpty() || (attachmentManager != null && canUploadAttachments)) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = "图片附件 (${attachments.size}/10)",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        if (onUploadAttachment != null && canUploadAttachments) {
                            TextButton(
                                enabled = !isUploadingAttachment && attachments.size < 10,
                                onClick = {
                                    imagePickerLauncher.launch(
                                        PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly),
                                    )
                                },
                            ) {
                                Text(
                                    when {
                                        isUploadingAttachment -> "上传中..."
                                        attachments.size >= 10 -> "已达上限"
                                        else -> "添加图片"
                                    },
                                )
                            }
                        }
                    }

                    if (isUploadingAttachment) {
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    }

                    val displayedAttachmentError = attachmentError ?: attachmentUiState.lastError
                    if (!displayedAttachmentError.isNullOrBlank()) {
                        Text(
                            text = displayedAttachmentError,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }

                    if (attachments.isNotEmpty()) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            attachments.forEach { attachment ->
                                val cachedPath = attachmentUiState.cachedPathsById[attachment.id]
                                val isLoadingThumb = attachment.id in attachmentUiState.loadingAttachmentIds
                                val isDeletingThumb = attachment.id in attachmentUiState.deletingAttachmentIds
                                LaunchedEffect(attachment.id, cachedPath, attachmentManager) {
                                    if (cachedPath == null && attachmentManager != null) {
                                        attachmentManager.loadImageFile(attachment)
                                    }
                                }
                                val thumbBitmap = remember(cachedPath) {
                                    cachedPath?.let { path -> decodeSampledImageBitmap(File(path), maxSidePx = 280) }
                                }
                                Surface(
                                    shape = RoundedCornerShape(10.dp),
                                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                                    color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.4f),
                                    modifier = Modifier
                                        .size(84.dp)
                                        .clip(RoundedCornerShape(10.dp))
                                        .clickable(enabled = !isDeletingThumb) {
                                            previewAttachment = attachment
                                        },
                                ) {
                                    Box(modifier = Modifier.fillMaxWidth()) {
                                        if (thumbBitmap != null) {
                                            Image(
                                                bitmap = thumbBitmap,
                                                contentDescription = attachment.name,
                                                contentScale = ContentScale.Crop,
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .height(84.dp),
                                            )
                                        } else {
                                            Column(
                                                modifier = Modifier
                                                    .align(Alignment.Center)
                                                    .padding(6.dp),
                                                horizontalAlignment = Alignment.CenterHorizontally,
                                                verticalArrangement = Arrangement.spacedBy(4.dp),
                                            ) {
                                                if (isLoadingThumb) {
                                                    CircularProgressIndicator(
                                                        modifier = Modifier.size(18.dp),
                                                        strokeWidth = 2.dp,
                                                    )
                                                } else {
                                                    Icon(
                                                        painter = painterResource(R.drawable.ic_image),
                                                        contentDescription = null,
                                                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                                        modifier = Modifier.size(20.dp),
                                                    )
                                                }
                                                Text(
                                                    text = attachment.name,
                                                    style = MaterialTheme.typography.labelSmall,
                                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                            }
                                        }

                                        if (onDeleteAttachment != null && canUploadAttachments) {
                                            Surface(
                                                shape = RoundedCornerShape(999.dp),
                                                color = MaterialTheme.colorScheme.surface.copy(alpha = 0.86f),
                                                modifier = Modifier
                                                    .align(Alignment.TopEnd)
                                                    .padding(4.dp)
                                                    .size(22.dp)
                                                    .clip(RoundedCornerShape(999.dp))
                                                    .clickable(enabled = !isDeletingThumb) {
                                                        pendingDeleteAttachment = attachment
                                                    },
                                            ) {
                                                Box(contentAlignment = Alignment.Center) {
                                                    Icon(
                                                        painter = painterResource(R.drawable.ic_close),
                                                        contentDescription = "删除图片附件",
                                                        tint = MaterialTheme.colorScheme.error,
                                                        modifier = Modifier.size(13.dp),
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if (safeLinks.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "关联链接",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    safeLinks.forEach { resource ->
                        val url = resource.safeHttpsUrl ?: return@forEach
                        val hostLabel = runCatching { URI(url).host }.getOrNull().orEmpty()
                        val displayTitle = resource.displayName
                            ?: resource.applicationName
                            ?: hostLabel.ifEmpty { url }
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                            color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.4f),
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .clickable {
                                    runCatching {
                                        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
                                        context.startActivity(intent)
                                    }
                                },
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Icon(
                                    painter = painterResource(R.drawable.ic_link),
                                    contentDescription = null,
                                    tint = MaterialTheme.colorScheme.primary,
                                    modifier = Modifier.size(16.dp),
                                )
                                Spacer(Modifier.width(10.dp))
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = displayTitle,
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = MaterialTheme.colorScheme.onSurface,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = url,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            val createdLabel = remember(task.createdAt) { formatDetailTimestamp(task.createdAt) }
            val updatedLabel = remember(task.updatedAt) { formatDetailTimestamp(task.updatedAt) }
            if (createdLabel != null || updatedLabel != null) {
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    if (createdLabel != null) {
                        Text(
                            text = "创建于 $createdLabel",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.testTag("task_detail_created_at"),
                        )
                    }
                    if (updatedLabel != null) {
                        Text(
                            text = "更新于 $updatedLabel",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.testTag("task_detail_updated_at"),
                        )
                    }
                }
            }

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

            if (!saveError.isNullOrBlank()) {
                Text(
                    text = saveError!!,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = ::dismissAndClear) {
                    Text("取消")
                }
                Spacer(Modifier.size(8.dp))
                Button(
                    onClick = {
                        if (stepTooLong) {
                            saveError = "步骤最多 ${TodoRepository.MAX_TITLE_LENGTH} 个字符"
                            return@Button
                        }
                        val pendingAddedStep = if (trimmedStep.isNotEmpty()) {
                            TodoChecklistItem(
                                id = UUID.randomUUID().toString().lowercase(),
                                displayName = trimmedStep,
                                isChecked = false,
                            )
                        } else {
                            null
                        }
                        val effectiveChecklist = if (pendingAddedStep != null) {
                            checklistItems + pendingAddedStep
                        } else {
                            checklistItems
                        }
                        val effectiveChecklistChanges = when {
                            draft.checklistFullArrayDirty -> emptyList()
                            pendingAddedStep != null -> draft.pendingChecklistChanges + TodoChecklistChange.Added(pendingAddedStep)
                            else -> draft.pendingChecklistChanges
                        }
                        val checklistDirtyOrPendingStep = draft.checklistDirty || pendingAddedStep != null

                        val titlePatch = if (draft.titleDirty && trimmedTitle != task.value.title.trim()) {
                            trimmedTitle
                        } else {
                            null
                        }
                        val completedPatch = if (draft.completedDirty && completed != task.value.isCompleted) {
                            completed
                        } else {
                            null
                        }
                        val importantPatch = if (draft.importantDirty && important != task.value.isImportant) {
                            important
                        } else {
                            null
                        }
                        val listPatch = if (draft.listDirty && selectedListId != task.value.listId) {
                            OptionalPatch.Set(selectedListId)
                        } else {
                            OptionalPatch.Unchanged
                        }
                        val dueDatePatch = if (draft.dueDateDirty && selectedDueDate != task.value.dueDateKey) {
                            OptionalPatch.Set(selectedDueDate)
                        } else {
                            OptionalPatch.Unchanged
                        }
                        val reminderTimeChanged = reminderDateTime != task.value.reminderDateTime
                        val reminderOnChanged = isReminderOn != task.value.isReminderOn
                        val reminderDatePatch = if (draft.reminderDirty && reminderTimeChanged) {
                            OptionalPatch.Set(reminderDateTime)
                        } else {
                            OptionalPatch.Unchanged
                        }
                        val reminderOnPatch = if (draft.reminderDirty && reminderOnChanged) {
                            OptionalPatch.Set(isReminderOn)
                        } else {
                            OptionalPatch.Unchanged
                        }
                        val recurrencePatch = if (draft.recurrenceDirty && recurrence != task.value.recurrence) {
                            OptionalPatch.Set(recurrence)
                        } else {
                            OptionalPatch.Unchanged
                        }
                        val myDayPatch = if (draft.myDayDirty && myDayDate != task.value.myDayDate) {
                            OptionalPatch.Set(myDayDate)
                        } else {
                            OptionalPatch.Unchanged
                        }
                        val serverTags = TodoTagHelper.readTaskTags(task.value.tags)
                        val pendingTagRaw = newTagText.trim()
                        val effectiveTags: List<String>
                        val tagsDirtyOrPending: Boolean
                        if (pendingTagRaw.isNotEmpty()) {
                            if (pendingTagRaw.contains('\u0000') || TodoTagHelper.hasUnpairedSurrogate(pendingTagRaw)) {
                                saveError = "标签包含无效字符"
                                return@Button
                            }
                            val mergeResult = TodoTagHelper.mergeNewTag(tags, pendingTagRaw)
                            if (mergeResult.error != null) {
                                saveError = mergeResult.error
                                return@Button
                            }
                            effectiveTags = mergeResult.next
                            tagsDirtyOrPending = draft.tagsDirty || effectiveTags != tags
                        } else {
                            effectiveTags = tags
                            tagsDirtyOrPending = draft.tagsDirty
                        }
                        val tagsPatch = if (tagsDirtyOrPending && effectiveTags != serverTags) {
                            OptionalPatch.Set(effectiveTags)
                        } else {
                            OptionalPatch.Unchanged
                        }
                        val serverNote = TodoJson.extractPlainTextNote(task.value.body)
                        val notePatch = if (draft.noteDirty && noteText != serverNote) {
                            OptionalPatch.Set(noteText)
                        } else {
                            OptionalPatch.Unchanged
                        }
                        val checklistPatch = if (
                            draft.checklistFullArrayDirty &&
                            checklistDirtyOrPendingStep &&
                            effectiveChecklist != task.value.checklistItems
                        ) {
                            OptionalPatch.Set(effectiveChecklist)
                        } else {
                            OptionalPatch.Unchanged
                        }
                        val checklistChangesToSave = if (!draft.checklistFullArrayDirty) {
                            effectiveChecklistChanges
                        } else {
                            emptyList()
                        }

                        if (
                            titlePatch == null &&
                            completedPatch == null &&
                            importantPatch == null &&
                            listPatch is OptionalPatch.Unchanged &&
                            dueDatePatch is OptionalPatch.Unchanged &&
                            reminderDatePatch is OptionalPatch.Unchanged &&
                            reminderOnPatch is OptionalPatch.Unchanged &&
                            recurrencePatch is OptionalPatch.Unchanged &&
                            myDayPatch is OptionalPatch.Unchanged &&
                            tagsPatch is OptionalPatch.Unchanged &&
                            notePatch is OptionalPatch.Unchanged &&
                            checklistPatch is OptionalPatch.Unchanged &&
                            checklistChangesToSave.isEmpty()
                        ) {
                            dismissAndClear()
                        } else {
                            val error = onSave(
                                titlePatch,
                                completedPatch,
                                importantPatch,
                                listPatch,
                                dueDatePatch,
                                reminderDatePatch,
                                reminderOnPatch,
                                recurrencePatch,
                                myDayPatch,
                                tagsPatch,
                                notePatch,
                                checklistPatch,
                                checklistChangesToSave,
                            )
                            if (error != null) {
                                if (pendingAddedStep != null || pendingTagRaw.isNotEmpty()) {
                                    updateDraft(clearError = false) {
                                        val nextRows = if (pendingAddedStep != null) {
                                            it.checklistRows + ChecklistDraftRow(
                                                key = pendingAddedStep.id!!,
                                                item = pendingAddedStep,
                                            )
                                        } else {
                                            it.checklistRows
                                        }
                                        val nextChanges = if (pendingAddedStep != null && !it.checklistFullArrayDirty) {
                                            it.pendingChecklistChanges + TodoChecklistChange.Added(pendingAddedStep)
                                        } else {
                                            it.pendingChecklistChanges
                                        }
                                        it.copy(
                                            checklistRows = nextRows,
                                            pendingChecklistChanges = nextChanges,
                                            newStepText = if (pendingAddedStep != null) "" else it.newStepText,
                                            tags = if (pendingTagRaw.isNotEmpty()) effectiveTags else it.tags,
                                            newTagText = if (pendingTagRaw.isNotEmpty()) "" else it.newTagText,
                                            tagsDirty = it.tagsDirty || effectiveTags != it.tags,
                                        )
                                    }
                                }
                                saveError = error
                            } else {
                                TaskDetailDraftStore.remove(draftKey)
                            }
                        }
                    },
                    enabled = trimmedTitle.isNotEmpty() && !titleTooLong,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.primary,
                    ),
                ) {
                    Text("保存")
                }
            }
            Spacer(Modifier.height(4.dp))
        }
    }

    if (showDatePicker) {
        val datePickerState = rememberDatePickerState(
            initialSelectedDateMillis = TodoDateUtils.dateKeyToUtcMidnightMillis(selectedDueDate),
        )
        DatePickerDialog(
            onDismissRequest = { showDatePicker = false },
            confirmButton = {
                TextButton(
                    onClick = {
                        val nextDate = datePickerState.selectedDateMillis?.let(TodoDateUtils::epochMillisToDateKey)
                        updateDraft { it.copy(selectedDueDate = nextDate, dueDateDirty = true) }
                        showDatePicker = false
                    },
                ) {
                    Text("确定")
                }
            },
            dismissButton = {
                TextButton(onClick = { showDatePicker = false }) {
                    Text("取消")
                }
            },
        ) {
            DatePicker(state = datePickerState)
        }
    }

    if (showCustomEndDatePicker) {
        val endDatePickerState = rememberDatePickerState(
            initialSelectedDateMillis = TodoDateUtils.dateKeyToUtcMidnightMillis(customRecurrenceEndDateKey),
        )
        DatePickerDialog(
            onDismissRequest = { showCustomEndDatePicker = false },
            confirmButton = {
                TextButton(
                    onClick = {
                        endDatePickerState.selectedDateMillis?.let(TodoDateUtils::epochMillisToDateKey)?.let { key ->
                            customRecurrenceEndDateKey = key
                        }
                        showCustomEndDatePicker = false
                    },
                ) {
                    Text("确定")
                }
            },
            dismissButton = {
                TextButton(onClick = { showCustomEndDatePicker = false }) {
                    Text("取消")
                }
            },
        ) {
            DatePicker(state = endDatePickerState)
        }
    }

    if (showReminderDatePicker) {
        val existingReminderLocal = remember(reminderDateTime) {
            TodoDateUtils.parseLocalDateTime(reminderDateTime)
                ?.withZoneSameInstant(ZoneId.systemDefault())
                ?.toLocalDate()
                ?.toString()
        }
        val datePickerState = rememberDatePickerState(
            initialSelectedDateMillis = TodoDateUtils.dateKeyToUtcMidnightMillis(existingReminderLocal ?: todayKey),
        )
        DatePickerDialog(
            onDismissRequest = { showReminderDatePicker = false },
            confirmButton = {
                TextButton(
                    onClick = {
                        val chosenKey = datePickerState.selectedDateMillis?.let(TodoDateUtils::epochMillisToDateKey)
                            ?: todayKey
                        pendingReminderDateKey = chosenKey
                        showReminderDatePicker = false
                        showReminderTimePicker = true
                    },
                ) {
                    Text("下一步")
                }
            },
            dismissButton = {
                TextButton(onClick = { showReminderDatePicker = false }) {
                    Text("取消")
                }
            },
        ) {
            DatePicker(state = datePickerState)
        }
    }

    if (showReminderTimePicker) {
        val existingZoned = remember(reminderDateTime) {
            TodoDateUtils.parseLocalDateTime(reminderDateTime)
                ?.withZoneSameInstant(ZoneId.systemDefault())
                ?: ZonedDateTime.now().plusHours(1)
        }
        val timePickerState = rememberTimePickerState(
            initialHour = existingZoned.hour,
            initialMinute = existingZoned.minute,
            is24Hour = true,
        )
        AlertDialog(
            onDismissRequest = { showReminderTimePicker = false },
            title = { Text("选择提醒时间") },
            text = { TimePicker(state = timePickerState) },
            confirmButton = {
                TextButton(
                    onClick = {
                        val dateKey = pendingReminderDateKey ?: todayKey
                        val localDate = runCatching { LocalDate.parse(dateKey) }.getOrElse { LocalDate.now() }
                        val zoned = localDate
                            .atTime(LocalTime.of(timePickerState.hour, timePickerState.minute))
                            .atZone(ZoneId.systemDefault())
                        val encoded = TodoDateUtils.encodeLocalReminderDateTime(zoned)
                        updateDraft {
                            it.copy(
                                reminderDateTime = encoded,
                                isReminderOn = true,
                                reminderDirty = true,
                            )
                        }
                        showReminderTimePicker = false
                    },
                ) {
                    Text("确定")
                }
            },
            dismissButton = {
                TextButton(onClick = { showReminderTimePicker = false }) {
                    Text("取消")
                }
            },
        )
    }

    if (showDeleteConfirm) {
        AlertDialog(
            onDismissRequest = { showDeleteConfirm = false },
            title = { Text("删除这条待办？") },
            text = { Text("删除后无法撤销。") },
            confirmButton = {
                TextButton(
                    onClick = {
                        showDeleteConfirm = false
                        deleteAndClear()
                    },
                ) {
                    Text("删除", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { showDeleteConfirm = false }) {
                    Text("取消")
                }
            },
        )
    }

    val targetDeleteAttachment = pendingDeleteAttachment
    if (targetDeleteAttachment != null && onDeleteAttachment != null) {
        AlertDialog(
            onDismissRequest = { pendingDeleteAttachment = null },
            title = { Text("删除图片附件？") },
            text = {
                Text("将永久删除“${targetDeleteAttachment.name}”（${TodoAttachmentImageInspector.formatFileSize(targetDeleteAttachment.size)}）。")
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingDeleteAttachment = null
                        attachmentError = null
                        coroutineScope.launch {
                            val err = onDeleteAttachment(targetDeleteAttachment.id)
                            if (!err.isNullOrBlank()) {
                                attachmentError = err
                            }
                        }
                    },
                ) {
                    Text("删除", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingDeleteAttachment = null }) {
                    Text("取消")
                }
            },
        )
    }

    val currentPreview = previewAttachment
    if (currentPreview != null) {
        val cachedPreviewPath = attachmentUiState.cachedPathsById[currentPreview.id]
        LaunchedEffect(currentPreview.id, cachedPreviewPath, attachmentManager) {
            if (cachedPreviewPath == null && attachmentManager != null) {
                attachmentManager.loadImageFile(currentPreview)
            }
        }
        val previewBitmap = remember(cachedPreviewPath) {
            cachedPreviewPath?.let { path -> decodeSampledImageBitmap(File(path), maxSidePx = 2048) }
        }
        Dialog(
            onDismissRequest = { previewAttachment = null },
            properties = DialogProperties(usePlatformDefaultWidth = false),
        ) {
            Surface(
                color = Color.Black.copy(alpha = 0.94f),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 24.dp),
                shape = RoundedCornerShape(16.dp),
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = currentPreview.name,
                                style = MaterialTheme.typography.titleSmall,
                                color = Color.White,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = TodoAttachmentImageInspector.formatFileSize(currentPreview.size),
                                style = MaterialTheme.typography.labelSmall,
                                color = Color.White.copy(alpha = 0.72f),
                            )
                        }
                        if (onDeleteAttachment != null && canUploadAttachments) {
                            TextButton(
                                onClick = {
                                    previewAttachment = null
                                    pendingDeleteAttachment = currentPreview
                                },
                            ) {
                                Text("删除", color = MaterialTheme.colorScheme.error)
                            }
                        }
                        TextButton(onClick = { previewAttachment = null }) {
                            Text("关闭", color = Color.White)
                        }
                    }

                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(420.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        if (previewBitmap != null) {
                            Image(
                                bitmap = previewBitmap,
                                contentDescription = currentPreview.name,
                                contentScale = ContentScale.Fit,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        } else {
                            CircularProgressIndicator(color = Color.White)
                        }
                    }
                }
            }
        }
    }
}

private fun decodeSampledImageBitmap(file: File, maxSidePx: Int): ImageBitmap? {
    if (!file.exists()) return null
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(file.absolutePath, bounds)
    val srcWidth = bounds.outWidth
    val srcHeight = bounds.outHeight
    if (srcWidth <= 0 || srcHeight <= 0) return null

    var inSampleSize = 1
    while (srcWidth / inSampleSize > maxSidePx || srcHeight / inSampleSize > maxSidePx) {
        inSampleSize *= 2
    }
    val decodeOpts = BitmapFactory.Options().apply { this.inSampleSize = inSampleSize }
    val rawBitmap = BitmapFactory.decodeFile(file.absolutePath, decodeOpts) ?: return null

    val orientation = runCatching {
        ExifInterface(file.absolutePath).getAttributeInt(
            ExifInterface.TAG_ORIENTATION,
            ExifInterface.ORIENTATION_NORMAL,
        )
    }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)

    val matrix = Matrix()
    when (orientation) {
        ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
        ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
        ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
        ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.preScale(-1f, 1f)
        ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.preScale(1f, -1f)
        ExifInterface.ORIENTATION_TRANSPOSE -> {
            matrix.postRotate(90f)
            matrix.preScale(-1f, 1f)
        }
        ExifInterface.ORIENTATION_TRANSVERSE -> {
            matrix.postRotate(270f)
            matrix.preScale(-1f, 1f)
        }
    }
    val oriented = if (!matrix.isIdentity) {
        android.graphics.Bitmap.createBitmap(
            rawBitmap,
            0,
            0,
            rawBitmap.width,
            rawBitmap.height,
            matrix,
            true,
        ).also {
            if (it !== rawBitmap) rawBitmap.recycle()
        }
    } else {
        rawBitmap
    }
    return oriented.asImageBitmap()
}
