package `fun`.yunle.todo.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.R
import `fun`.yunle.todo.auth.AuthSnapshot
import `fun`.yunle.todo.auth.AuthStatus
import `fun`.yunle.todo.auth.TodoAuthManager
import `fun`.yunle.todo.data.DueTone
import `fun`.yunle.todo.data.SyncUiState
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.ui.theme.ImportantAmber
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter

sealed interface TodoFilter {
    data object Today : TodoFilter
    data object Important : TodoFilter
    data object All : TodoFilter
    data class CustomList(val listId: String) : TodoFilter
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
fun TodoHomeScreen(
    repository: TodoRepository,
    authManager: TodoAuthManager,
    initialTaskId: String? = null,
    onConsumedInitialTask: () -> Unit = {},
    onStartLogin: (switchAccount: Boolean) -> Unit = {},
    onSyncNow: () -> Unit = {},
    onSignOut: () -> Unit = {},
) {
    val snapshot by repository.snapshot.collectAsState()
    val syncState by repository.syncState.collectAsState()
    val authSnapshot by authManager.snapshot.collectAsState()
    val haptic = LocalHapticFeedback.current

    var filterKey by rememberSaveable { mutableStateOf("today") }
    val activeFilter = remember(filterKey, snapshot.lists) {
        when {
            filterKey == "today" -> TodoFilter.Today
            filterKey == "important" -> TodoFilter.Important
            filterKey == "all" -> TodoFilter.All
            filterKey.startsWith("list:") -> {
                val id = filterKey.removePrefix("list:")
                if (snapshot.lists.any { it.id == id }) TodoFilter.CustomList(id) else TodoFilter.All
            }
            else -> TodoFilter.Today
        }
    }

    var showCompleted by rememberSaveable { mutableStateOf(false) }
    var editingTaskId by rememberSaveable { mutableStateOf<String?>(null) }
    var showCreateListDialog by rememberSaveable { mutableStateOf(false) }
    var managingListId by rememberSaveable { mutableStateOf<String?>(null) }
    var showSyncSheet by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(initialTaskId) {
        if (!initialTaskId.isNullOrBlank()) {
            editingTaskId = initialTaskId.lowercase()
            filterKey = "all"
            onConsumedInitialTask()
        }
    }

    val today = LocalDate.now()
    val todayKey = TodoDateUtils.todayKey(today)

    val filteredTasks = remember(snapshot.tasks, activeFilter, today) {
        snapshot.tasks.filter { task ->
            when (activeFilter) {
                TodoFilter.Today -> TodoDateUtils.isDueTodayOrOverdue(task.value.dueDateKey, today)
                TodoFilter.Important -> task.value.isImportant
                TodoFilter.All -> true
                is TodoFilter.CustomList -> task.value.listId == activeFilter.listId
            }
        }
    }

    val activeTasks = remember(filteredTasks, today) {
        filteredTasks
            .filter { !it.value.isCompleted }
            .sortedWith(
                compareByDescending<TodoTaskItem> { TodoDateUtils.isDueTodayOrOverdue(it.value.dueDateKey, today) }
                    .thenBy { it.value.dueDateKey ?: "9999-99-99" }
                    .thenByDescending { it.value.isImportant }
                    .thenByDescending { it.updatedAt },
            )
    }

    val completedTasks = remember(filteredTasks) {
        filteredTasks
            .filter { it.value.isCompleted }
            .sortedByDescending { it.updatedAt }
    }

    val headerTitle = when (activeFilter) {
        TodoFilter.Today -> "今天"
        TodoFilter.Important -> "重要"
        TodoFilter.All -> "全部待办"
        is TodoFilter.CustomList -> snapshot.listTitleById(activeFilter.listId) ?: "清单"
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        contentWindowInsets = WindowInsets(0, 0, 0, 0),
        bottomBar = {
            DockedQuickAddBar(
                activeFilter = activeFilter,
                onSubmit = { title, dueToday, important ->
                    val listId = (activeFilter as? TodoFilter.CustomList)?.listId
                    repository.createTask(
                        title = title,
                        listId = listId,
                        important = important,
                        dueDateKey = if (dueToday) todayKey else null,
                    )
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                },
            )
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .statusBarsPadding(),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.Bottom,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = headerTitle,
                        style = MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.Bold),
                        color = MaterialTheme.colorScheme.onBackground,
                    )
                    if (activeTasks.isNotEmpty()) {
                        Text(
                            text = "${activeTasks.size}",
                            style = MaterialTheme.typography.titleMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(bottom = 2.dp),
                        )
                    }
                }

                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (activeFilter is TodoFilter.CustomList) {
                        TextButton(onClick = { managingListId = activeFilter.listId }) {
                            Text("管理清单")
                        }
                    }
                    IconButton(onClick = { showSyncSheet = true }) {
                        Box(contentAlignment = Alignment.TopEnd) {
                            val cloudTint = when {
                                authSnapshot.status == AuthStatus.REAUTH_REQUIRED -> MaterialTheme.colorScheme.error
                                authSnapshot.status == AuthStatus.AUTHENTICATED -> MaterialTheme.colorScheme.primary
                                else -> MaterialTheme.colorScheme.onSurfaceVariant
                            }
                            Icon(
                                painter = painterResource(R.drawable.ic_cloud),
                                contentDescription = "同步与账号",
                                tint = cloudTint,
                                modifier = Modifier.size(22.dp),
                            )
                            if (syncState.isSyncing || snapshot.pendingMutationCount > 0 || authSnapshot.status == AuthStatus.REAUTH_REQUIRED) {
                                Box(
                                    modifier = Modifier
                                        .size(7.dp)
                                        .clip(CircleShape)
                                        .background(
                                            if (authSnapshot.status == AuthStatus.REAUTH_REQUIRED) {
                                                MaterialTheme.colorScheme.error
                                            } else {
                                                ImportantAmber
                                            },
                                        ),
                                )
                            }
                        }
                    }
                }
            }

            LazyRow(
                contentPadding = PaddingValues(horizontal = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                item(key = "today") {
                    FilterChip(
                        selected = activeFilter is TodoFilter.Today,
                        onClick = { filterKey = "today" },
                        label = { Text("今天") },
                        leadingIcon = {
                            Icon(
                                painter = painterResource(R.drawable.ic_today),
                                contentDescription = null,
                                modifier = Modifier.size(16.dp),
                            )
                        },
                    )
                }
                item(key = "important") {
                    FilterChip(
                        selected = activeFilter is TodoFilter.Important,
                        onClick = { filterKey = "important" },
                        label = { Text("重要") },
                        leadingIcon = {
                            Icon(
                                painter = painterResource(R.drawable.ic_star_outline),
                                contentDescription = null,
                                modifier = Modifier.size(16.dp),
                            )
                        },
                    )
                }
                item(key = "all") {
                    FilterChip(
                        selected = activeFilter is TodoFilter.All,
                        onClick = { filterKey = "all" },
                        label = { Text("全部") },
                        leadingIcon = {
                            Icon(
                                painter = painterResource(R.drawable.ic_inbox),
                                contentDescription = null,
                                modifier = Modifier.size(16.dp),
                            )
                        },
                    )
                }
                items(snapshot.lists, key = { it.id }) { list ->
                    val isSelected = activeFilter is TodoFilter.CustomList && activeFilter.listId == list.id
                    Surface(
                        shape = RoundedCornerShape(8.dp),
                        color = if (isSelected) {
                            MaterialTheme.colorScheme.secondaryContainer
                        } else {
                            Color.Transparent
                        },
                        border = if (isSelected) {
                            null
                        } else {
                            androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outline)
                        },
                        modifier = Modifier
                            .padding(vertical = 8.dp)
                            .height(32.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .combinedClickable(
                                onClick = { filterKey = "list:${list.id}" },
                                onLongClick = { managingListId = list.id },
                            ),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.padding(horizontal = 12.dp),
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.ic_list),
                                contentDescription = null,
                                tint = if (isSelected) {
                                    MaterialTheme.colorScheme.onSecondaryContainer
                                } else {
                                    MaterialTheme.colorScheme.onSurfaceVariant
                                },
                                modifier = Modifier.size(15.dp),
                            )
                            Spacer(Modifier.width(6.dp))
                            Text(
                                text = list.value.title,
                                style = MaterialTheme.typography.labelLarge,
                                color = if (isSelected) {
                                    MaterialTheme.colorScheme.onSecondaryContainer
                                } else {
                                    MaterialTheme.colorScheme.onSurfaceVariant
                                },
                                maxLines = 1,
                            )
                        }
                    }
                }
                item(key = "add_list") {
                    FilterChip(
                        selected = false,
                        onClick = { showCreateListDialog = true },
                        label = { Text("清单") },
                        leadingIcon = {
                            Icon(
                                painter = painterResource(R.drawable.ic_add),
                                contentDescription = null,
                                modifier = Modifier.size(16.dp),
                            )
                        },
                        colors = FilterChipDefaults.filterChipColors(
                            labelColor = MaterialTheme.colorScheme.primary,
                            iconColor = MaterialTheme.colorScheme.primary,
                        ),
                    )
                }
            }

            Spacer(Modifier.height(4.dp))

            if (activeTasks.isEmpty() && completedTasks.isEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = 32.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = when (activeFilter) {
                                TodoFilter.Today -> "今天还没有安排"
                                TodoFilter.Important -> "暂无标星的重要待办"
                                else -> "清单是空的"
                            },
                            style = MaterialTheme.typography.titleMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Text(
                            text = "在下方输入框直接记一条，回车即存",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.75f),
                        )
                    }
                }
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    items(activeTasks, key = { it.id }) { task ->
                        TaskRowCard(
                            task = task,
                            listTitle = if (activeFilter is TodoFilter.CustomList) null else snapshot.listTitleById(task.value.listId),
                            today = today,
                            onToggleComplete = {
                                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                repository.toggleTaskCompleted(task.id)
                            },
                            onToggleImportant = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                repository.toggleTaskImportant(task.id)
                            },
                            onClick = { editingTaskId = task.id },
                        )
                    }

                    if (completedTasks.isNotEmpty()) {
                        item(key = "completed_header") {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable { showCompleted = !showCompleted }
                                    .padding(horizontal = 4.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = "已完成 (${completedTasks.size})",
                                    style = MaterialTheme.typography.labelLarge,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                                Text(
                                    text = if (showCompleted) "收起" else "展开",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = MaterialTheme.colorScheme.primary,
                                )
                            }
                        }
                        if (showCompleted) {
                            items(completedTasks, key = { it.id }) { task ->
                                TaskRowCard(
                                    task = task,
                                    listTitle = if (activeFilter is TodoFilter.CustomList) null else snapshot.listTitleById(task.value.listId),
                                    today = today,
                                    onToggleComplete = {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        repository.toggleTaskCompleted(task.id)
                                    },
                                    onToggleImportant = {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        repository.toggleTaskImportant(task.id)
                                    },
                                    onClick = { editingTaskId = task.id },
                                )
                            }
                        }
                    }

                    item(key = "bottom_spacer") {
                        Spacer(Modifier.height(12.dp))
                    }
                }
            }
        }
    }

    val editingTask = editingTaskId?.let { id -> snapshot.tasks.firstOrNull { it.id == id } }
    if (editingTask != null) {
        TaskDetailSheet(
            task = editingTask,
            lists = snapshot.lists,
            onDismiss = { editingTaskId = null },
            onSave = { title, completed, important, listId, dueDateKey, noteText ->
                repository.updateTask(
                    taskId = editingTask.id,
                    title = title,
                    completed = completed,
                    important = important,
                    listId = listId,
                    dueDateKey = dueDateKey,
                    noteText = noteText,
                )
                editingTaskId = null
            },
            onDelete = {
                repository.deleteTask(editingTask.id)
                editingTaskId = null
            },
        )
    }

    if (showCreateListDialog) {
        CreateListDialog(
            onDismiss = { showCreateListDialog = false },
            onCreate = { title ->
                val created = repository.createList(title)
                if (created != null) {
                    filterKey = "list:${created.id}"
                }
                showCreateListDialog = false
            },
        )
    }

    val managingList = managingListId?.let { id -> snapshot.lists.firstOrNull { it.id == id } }
    if (managingList != null) {
        ManageListDialog(
            list = managingList,
            onDismiss = { managingListId = null },
            onRename = { newTitle ->
                repository.renameList(managingList.id, newTitle)
                managingListId = null
            },
            onDelete = {
                repository.deleteList(managingList.id)
                if (filterKey == "list:${managingList.id}") {
                    filterKey = "today"
                }
                managingListId = null
            },
        )
    }

    if (showSyncSheet) {
        val guestCount = remember(snapshot.activeUid, snapshot.tasks.size) {
            repository.localGuestTaskCount()
        }
        SyncInfoSheet(
            authSnapshot = authSnapshot,
            syncState = syncState,
            activeUid = snapshot.activeUid,
            pendingCount = snapshot.pendingMutationCount,
            taskCount = snapshot.tasks.size,
            lastSyncedAt = snapshot.lastSyncedAt,
            localGuestTaskCount = guestCount,
            onDismiss = { showSyncSheet = false },
            onLogin = { switchAccount ->
                authManager.clearError()
                onStartLogin(switchAccount)
            },
            onSyncNow = onSyncNow,
            onMigrateLocal = {
                repository.migrateLocalTasksToActiveAccount()
            },
            onSignOut = {
                onSignOut()
                showSyncSheet = false
            },
        )
    }
}

@Composable
private fun TaskRowCard(
    task: TodoTaskItem,
    listTitle: String?,
    today: LocalDate,
    onToggleComplete: () -> Unit,
    onToggleImportant: () -> Unit,
    onClick: () -> Unit,
) {
    val completed = task.value.isCompleted
    val dueDisplay = remember(task.value.dueDateKey, today) {
        TodoDateUtils.formatDueDisplay(task.value.dueDateKey, today)
    }
    val hasNote = remember(task.value.body) {
        TodoJson.extractPlainTextNote(task.value.body).isNotEmpty()
    }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.surface,
        tonalElevation = 0.dp,
        shadowElevation = 0.dp,
        border = androidx.compose.foundation.BorderStroke(
            width = 1.dp,
            color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.7f),
        ),
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .clickable(onClick = onClick),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(
                onClick = onToggleComplete,
                modifier = Modifier.size(44.dp),
            ) {
                Icon(
                    painter = painterResource(
                        if (completed) R.drawable.ic_checkbox_checked else R.drawable.ic_checkbox_unchecked,
                    ),
                    contentDescription = if (completed) "取消完成" else "完成",
                    tint = Color.Unspecified,
                    modifier = Modifier.size(22.dp),
                )
            }

            Column(
                modifier = Modifier
                    .weight(1f)
                    .padding(vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Text(
                    text = task.value.title,
                    style = MaterialTheme.typography.bodyLarge,
                    color = if (completed) {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    } else {
                        MaterialTheme.colorScheme.onSurface
                    },
                    textDecoration = if (completed) TextDecoration.LineThrough else TextDecoration.None,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )

                if (dueDisplay != null || !listTitle.isNullOrBlank() || hasNote) {
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (dueDisplay != null) {
                            val dueColor = when {
                                completed -> MaterialTheme.colorScheme.onSurfaceVariant
                                dueDisplay.tone == DueTone.OVERDUE -> MaterialTheme.colorScheme.error
                                dueDisplay.tone == DueTone.TODAY -> MaterialTheme.colorScheme.primary
                                else -> MaterialTheme.colorScheme.onSurfaceVariant
                            }
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(3.dp),
                            ) {
                                Icon(
                                    painter = painterResource(R.drawable.ic_calendar),
                                    contentDescription = null,
                                    tint = dueColor,
                                    modifier = Modifier.size(12.dp),
                                )
                                Text(
                                    text = dueDisplay.label,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = dueColor,
                                )
                            }
                        }
                        if (!listTitle.isNullOrBlank()) {
                            Text(
                                text = listTitle,
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (hasNote) {
                            Text(
                                text = "备注",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.8f),
                            )
                        }
                    }
                }
            }

            IconButton(
                onClick = onToggleImportant,
                modifier = Modifier.size(44.dp),
            ) {
                Icon(
                    painter = painterResource(
                        if (task.value.isImportant) R.drawable.ic_star else R.drawable.ic_star_outline,
                    ),
                    contentDescription = if (task.value.isImportant) "取消重要" else "标为重要",
                    tint = if (task.value.isImportant) {
                        ImportantAmber
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.55f)
                    },
                    modifier = Modifier.size(20.dp),
                )
            }
        }
    }
}

@Composable
private fun DockedQuickAddBar(
    activeFilter: TodoFilter,
    onSubmit: (title: String, dueToday: Boolean, important: Boolean) -> Unit,
) {
    var text by rememberSaveable { mutableStateOf("") }
    var isFocused by remember { mutableStateOf(false) }
    var dueToday by remember(activeFilter) { mutableStateOf(activeFilter is TodoFilter.Today) }
    var important by remember(activeFilter) { mutableStateOf(activeFilter is TodoFilter.Important) }

    val trimmed = text.trim()
    val titleLength = trimmed.codePointCount(0, trimmed.length)
    val titleTooLong = titleLength > TodoRepository.MAX_TITLE_LENGTH

    fun submit() {
        if (trimmed.isEmpty() || titleTooLong) return
        onSubmit(trimmed, dueToday, important)
        text = ""
    }

    Surface(
        color = MaterialTheme.colorScheme.surface,
        tonalElevation = 2.dp,
        shadowElevation = 6.dp,
        modifier = Modifier
            .fillMaxWidth()
            .navigationBarsPadding()
            .imePadding(),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

            AnimatedVisibility(visible = isFocused || text.isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    FilterChip(
                        selected = dueToday,
                        onClick = { dueToday = !dueToday },
                        label = { Text("今天") },
                        leadingIcon = {
                            Icon(
                                painter = painterResource(R.drawable.ic_today),
                                contentDescription = null,
                                modifier = Modifier.size(15.dp),
                            )
                        },
                    )
                    FilterChip(
                        selected = important,
                        onClick = { important = !important },
                        label = { Text("重要") },
                        leadingIcon = {
                            Icon(
                                painter = painterResource(
                                    if (important) R.drawable.ic_star else R.drawable.ic_star_outline,
                                ),
                                contentDescription = null,
                                modifier = Modifier.size(15.dp),
                            )
                        },
                    )
                }
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .clip(RoundedCornerShape(12.dp))
                        .background(MaterialTheme.colorScheme.surfaceVariant)
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                ) {
                    if (text.isEmpty()) {
                        Text(
                            text = "添加待办…",
                            style = MaterialTheme.typography.bodyLarge,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    BasicTextField(
                        value = text,
                        onValueChange = { text = it },
                        singleLine = true,
                        textStyle = MaterialTheme.typography.bodyLarge.copy(
                            color = MaterialTheme.colorScheme.onSurface,
                        ),
                        cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                        keyboardActions = KeyboardActions(onDone = { submit() }),
                        modifier = Modifier
                            .fillMaxWidth()
                            .onFocusChanged { isFocused = it.isFocused },
                    )
                }

                val canSubmit = trimmed.isNotEmpty() && !titleTooLong
                IconButton(
                    onClick = { submit() },
                    enabled = canSubmit,
                    modifier = Modifier
                        .size(44.dp)
                        .clip(CircleShape)
                        .background(
                            if (canSubmit) {
                                MaterialTheme.colorScheme.primary
                            } else {
                                MaterialTheme.colorScheme.surfaceVariant
                            },
                        ),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_add),
                        contentDescription = "添加",
                        tint = if (canSubmit) {
                            MaterialTheme.colorScheme.onPrimary
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        },
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
            if (titleTooLong) {
                Text(
                    text = "标题最多 ${TodoRepository.MAX_TITLE_LENGTH} 个字符（当前 $titleLength）",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.padding(horizontal = 20.dp).padding(bottom = 8.dp),
                )
            }
        }
    }
}

@Composable
private fun CreateListDialog(
    onDismiss: () -> Unit,
    onCreate: (String) -> Unit,
) {
    var title by remember { mutableStateOf("") }
    val trimmed = title.trim()
    val tooLong = trimmed.codePointCount(0, trimmed.length) > TodoRepository.MAX_TITLE_LENGTH
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("新建清单") },
        text = {
            OutlinedTextField(
                value = title,
                onValueChange = { title = it },
                label = { Text("清单名称") },
                isError = tooLong,
                supportingText = if (tooLong) {
                    { Text("清单名称最多 ${TodoRepository.MAX_TITLE_LENGTH} 个字符") }
                } else {
                    null
                },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
        },
        confirmButton = {
            TextButton(
                onClick = { onCreate(trimmed) },
                enabled = trimmed.isNotEmpty() && !tooLong,
            ) {
                Text("创建")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("取消")
            }
        },
    )
}

@Composable
private fun ManageListDialog(
    list: TodoListItem,
    onDismiss: () -> Unit,
    onRename: (String) -> Unit,
    onDelete: () -> Unit,
) {
    var title by remember(list.id) { mutableStateOf(list.value.title) }
    val trimmed = title.trim()
    val tooLong = trimmed.codePointCount(0, trimmed.length) > TodoRepository.MAX_TITLE_LENGTH
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("管理清单") },
        text = {
            OutlinedTextField(
                value = title,
                onValueChange = { title = it },
                label = { Text("清单名称") },
                isError = tooLong,
                supportingText = if (tooLong) {
                    { Text("清单名称最多 ${TodoRepository.MAX_TITLE_LENGTH} 个字符") }
                } else {
                    null
                },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
        },
        confirmButton = {
            TextButton(
                onClick = { onRename(trimmed) },
                enabled = trimmed.isNotEmpty() && !tooLong,
            ) {
                Text("重命名")
            }
        },
        dismissButton = {
            Row {
                TextButton(onClick = onDelete) {
                    Text("删除清单", color = MaterialTheme.colorScheme.error)
                }
                TextButton(onClick = onDismiss) {
                    Text("关闭")
                }
            }
        },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SyncInfoSheet(
    authSnapshot: AuthSnapshot,
    syncState: SyncUiState,
    activeUid: String,
    pendingCount: Int,
    taskCount: Int,
    lastSyncedAt: Long?,
    localGuestTaskCount: Int,
    onDismiss: () -> Unit,
    onLogin: (switchAccount: Boolean) -> Unit,
    onSyncNow: () -> Unit,
    onMigrateLocal: () -> Unit,
    onSignOut: () -> Unit,
) {
    val lastSyncedLabel = remember(lastSyncedAt) {
        lastSyncedAt?.let {
            DateTimeFormatter.ofPattern("MM-dd HH:mm")
                .withZone(ZoneId.systemDefault())
                .format(Instant.ofEpochMilli(it))
        } ?: "尚未同步"
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = MaterialTheme.colorScheme.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp)
                .padding(bottom = 28.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = "云同步与账号",
                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
            )

            when (authSnapshot.status) {
                AuthStatus.GUEST -> {
                    Text(
                        text = "当前为本地离线模式，共保存 $taskCount 条待办。登录后可与 Web、云生 iOS 与 Augma macOS 实时双向同步。",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    if (!authSnapshot.errorMessage.isNullOrBlank()) {
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = MaterialTheme.colorScheme.error.copy(alpha = 0.1f),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(
                                text = authSnapshot.errorMessage,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.error,
                                modifier = Modifier.padding(12.dp),
                            )
                        }
                    }
                    Button(
                        onClick = { onLogin(false) },
                        enabled = !authSnapshot.busy,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        if (authSnapshot.busy) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(16.dp),
                                strokeWidth = 2.dp,
                                color = MaterialTheme.colorScheme.onPrimary,
                            )
                            Spacer(Modifier.width(8.dp))
                            Text("正在验证授权…")
                        } else {
                            Text("登录云乐坊账号同步")
                        }
                    }
                }

                AuthStatus.REAUTH_REQUIRED -> {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = MaterialTheme.colorScheme.error.copy(alpha = 0.1f),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier.padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = "登录状态已失效（账号：$activeUid）",
                                style = MaterialTheme.typography.labelLarge,
                                color = MaterialTheme.colorScheme.error,
                            )
                            Text(
                                text = authSnapshot.errorMessage
                                    ?: "你的离线修改与待发送队列（$pendingCount 条）已完整保留，重新授权后会自动继续同步。",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Button(
                            onClick = { onLogin(true) },
                            modifier = Modifier.weight(1f),
                        ) {
                            Text("重新授权")
                        }
                        OutlinedButton(onClick = onSignOut) {
                            Text("退出")
                        }
                    }
                }

                AuthStatus.AUTHENTICATED -> {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier.padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = "已连接云乐坊账号：$activeUid",
                                style = MaterialTheme.typography.labelLarge,
                            )
                            Text(
                                text = "待办 $taskCount 条 · 待发送队列 $pendingCount 条",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Text(
                                text = if (syncState.isSyncing) "正在同步…" else "最近同步：$lastSyncedLabel",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }

                    val feedback = syncState.lastError
                        ?: syncState.notices.lastOrNull()?.message
                        ?: authSnapshot.errorMessage
                    if (!feedback.isNullOrBlank()) {
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = if (syncState.lastError != null || authSnapshot.errorMessage != null) {
                                MaterialTheme.colorScheme.error.copy(alpha = 0.1f)
                            } else {
                                MaterialTheme.colorScheme.primary.copy(alpha = 0.1f)
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(
                                text = feedback,
                                style = MaterialTheme.typography.bodySmall,
                                color = if (syncState.lastError != null || authSnapshot.errorMessage != null) {
                                    MaterialTheme.colorScheme.error
                                } else {
                                    MaterialTheme.colorScheme.primary
                                },
                                modifier = Modifier.padding(12.dp),
                            )
                        }
                    }

                    if (localGuestTaskCount > 0) {
                        OutlinedButton(
                            onClick = onMigrateLocal,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text("导入本机离线待办 ($localGuestTaskCount 条)")
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Button(
                            onClick = onSyncNow,
                            enabled = !syncState.isSyncing,
                            modifier = Modifier.weight(1f),
                        ) {
                            if (syncState.isSyncing) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(16.dp),
                                    strokeWidth = 2.dp,
                                    color = MaterialTheme.colorScheme.onPrimary,
                                )
                                Spacer(Modifier.width(8.dp))
                                Text("同步中…")
                            } else {
                                Text("立即同步")
                            }
                        }
                        OutlinedButton(onClick = { onLogin(true) }) {
                            Text("切换账号")
                        }
                        TextButton(onClick = onSignOut) {
                            Text("退出", color = MaterialTheme.colorScheme.error)
                        }
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
            ) {
                TextButton(onClick = onDismiss) {
                    Text("关闭")
                }
            }
        }
    }
}
