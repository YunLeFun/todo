package `fun`.yunle.todo.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.R
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.model.OptionalPatch
import `fun`.yunle.todo.data.model.TodoChecklistItem
import `fun`.yunle.todo.data.model.TodoDateTime
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.TodoRecurrence
import `fun`.yunle.todo.data.model.TodoRecurrenceEngine
import `fun`.yunle.todo.data.model.TodoRecurrencePreset
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.ui.theme.ImportantAmber
import java.net.URI
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.util.UUID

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
    val noteText: String,
    val checklistItems: List<TodoChecklistItem>,
    val newStepText: String = "",
    val titleDirty: Boolean = false,
    val completedDirty: Boolean = false,
    val importantDirty: Boolean = false,
    val listDirty: Boolean = false,
    val dueDateDirty: Boolean = false,
    val reminderDirty: Boolean = false,
    val recurrenceDirty: Boolean = false,
    val myDayDirty: Boolean = false,
    val noteDirty: Boolean = false,
    val checklistDirty: Boolean = false,
) {
    companion object {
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
            noteText = TodoJson.extractPlainTextNote(task.value.body),
            checklistItems = task.value.checklistItems,
        )
    }

    fun reconcile(task: TodoTaskItem): TaskDetailDraft = copy(
        title = if (titleDirty) title else task.value.title,
        completed = if (completedDirty) completed else task.value.isCompleted,
        important = if (importantDirty) important else task.value.isImportant,
        selectedListId = if (listDirty) selectedListId else task.value.listId,
        selectedDueDate = if (dueDateDirty) selectedDueDate else task.value.dueDateKey,
        reminderDateTime = if (reminderDirty) reminderDateTime else task.value.reminderDateTime,
        isReminderOn = if (reminderDirty) isReminderOn else task.value.isReminderOn,
        recurrence = if (recurrenceDirty) recurrence else task.value.recurrence,
        myDayDate = if (myDayDirty) myDayDate else task.value.myDayDate,
        noteText = if (noteDirty) noteText else TodoJson.extractPlainTextNote(task.value.body),
        checklistItems = if (checklistDirty) checklistItems else task.value.checklistItems,
    )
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

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TaskDetailSheet(
    task: TodoTaskItem,
    lists: List<TodoListItem>,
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
        noteText: OptionalPatch<String?>,
        checklistItems: OptionalPatch<List<TodoChecklistItem>>,
    ) -> String?,
    onDelete: () -> Unit,
) {
    val context = LocalContext.current
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val draftKey = rememberSaveable(task.id) { UUID.randomUUID().toString() }
    var draft by remember(draftKey) { mutableStateOf(TaskDetailDraftStore.getOrCreate(draftKey, task)) }
    var saveError by remember(draftKey) { mutableStateOf<String?>(null) }
    var showDatePicker by remember { mutableStateOf(false) }
    var showReminderDatePicker by remember { mutableStateOf(false) }
    var pendingReminderDateKey by remember { mutableStateOf<String?>(null) }
    var showReminderTimePicker by remember { mutableStateOf(false) }
    var showDeleteConfirm by remember { mutableStateOf(false) }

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
        val nextStep = TodoChecklistItem(
            id = UUID.randomUUID().toString().lowercase(),
            displayName = trimmedStep,
            isChecked = false,
        )
        updateDraft {
            it.copy(
                checklistItems = it.checklistItems + nextStep,
                newStepText = "",
                checklistDirty = true,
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
                val totalSteps = checklistItems.size
                val doneSteps = checklistItems.count { it.isChecked }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "步骤",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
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
                            checklistItems.forEachIndexed { index, step ->
                                fun toggleStep() {
                                    updateDraft { cur ->
                                        cur.copy(
                                            checklistItems = cur.checklistItems.mapIndexed { i, item ->
                                                if (i == index) item.copy(isChecked = !item.isChecked) else item
                                            },
                                            checklistDirty = true,
                                        )
                                    }
                                }
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable { toggleStep() }
                                        .padding(horizontal = 6.dp, vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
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
                                                cur.copy(
                                                    checklistItems = cur.checklistItems.filterIndexed { i, _ -> i != index },
                                                    checklistDirty = true,
                                                )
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
                        val effectiveChecklist = if (trimmedStep.isNotEmpty()) {
                            checklistItems + TodoChecklistItem(
                                id = UUID.randomUUID().toString().lowercase(),
                                displayName = trimmedStep,
                                isChecked = false,
                            )
                        } else {
                            checklistItems
                        }
                        val checklistDirtyOrPendingStep = draft.checklistDirty || trimmedStep.isNotEmpty()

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
                        val serverNote = TodoJson.extractPlainTextNote(task.value.body)
                        val notePatch = if (draft.noteDirty && noteText != serverNote) {
                            OptionalPatch.Set(noteText)
                        } else {
                            OptionalPatch.Unchanged
                        }
                        val checklistPatch = if (checklistDirtyOrPendingStep && effectiveChecklist != task.value.checklistItems) {
                            OptionalPatch.Set(effectiveChecklist)
                        } else {
                            OptionalPatch.Unchanged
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
                            notePatch is OptionalPatch.Unchanged &&
                            checklistPatch is OptionalPatch.Unchanged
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
                                notePatch,
                                checklistPatch,
                            )
                            if (error != null) {
                                if (trimmedStep.isNotEmpty()) {
                                    updateDraft(clearError = false) {
                                        it.copy(
                                            checklistItems = effectiveChecklist,
                                            newStepText = "",
                                            checklistDirty = true,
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
}
