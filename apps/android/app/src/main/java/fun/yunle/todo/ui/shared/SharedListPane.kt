package `fun`.yunle.todo.ui.shared

import `fun`.yunle.todo.ui.tagAccent
import android.content.Context
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.R
import `fun`.yunle.todo.data.DueTone
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.model.TodoTagHelper
import `fun`.yunle.todo.data.shared.SharedCopyProjection
import `fun`.yunle.todo.data.shared.SharedListMember
import `fun`.yunle.todo.data.shared.SharedListRole
import `fun`.yunle.todo.data.shared.SharedListsRepository
import `fun`.yunle.todo.data.shared.SharedListsUiState
import `fun`.yunle.todo.data.shared.SharedTaskRecord
import `fun`.yunle.todo.data.shared.SharedTaskValue
import `fun`.yunle.todo.ui.CompletedSectionToggleHeader
import `fun`.yunle.todo.ui.SwipeToDeleteContainer
import `fun`.yunle.todo.ui.TaskCardShell
import `fun`.yunle.todo.ui.TaskTagChip
import `fun`.yunle.todo.ui.theme.ImportantAmber
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.UUID

private data class PendingSharedQuickAdd(
    val listId: String,
    val sourceKey: String,
    val rawInput: String,
    val title: String,
    val tags: List<String> = emptyList(),
    val taskId: String,
    val mutationId: String,
    val uid: String,
    val sessionId: String?,
)

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun SharedListPane(
    onSmart: (String, String?, () -> Unit) -> Unit,
    listId: String,
    sharedState: SharedListsUiState,
    repository: SharedListsRepository,
    snackbarHostState: SnackbarHostState,
    showBackArrow: Boolean,
    onNavigateBack: () -> Unit,
    onOpenSharedHelp: () -> Unit = {},
    showQuickCopyInviteBanner: Boolean = false,
    onDismissQuickCopyInviteBanner: () -> Unit = {},
) {
    val scope = rememberCoroutineScope()
    val haptic = LocalHapticFeedback.current
    val context = LocalContext.current
    val viewModePrefs = remember(context) {
        context.getSharedPreferences("yunle_todo_view_modes", Context.MODE_PRIVATE)
    }

    val summary = sharedState.lists.firstOrNull { it.id == listId }
    val snapshot = sharedState.snapshotsByListId[listId]
    val isLoading = listId in sharedState.loadingSnapshotIds

    var quickAddTitle by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf("") }
    var quickAddFocused by remember { mutableStateOf(false) }
    var isSubmittingQuickAdd by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf(false) }
    var pendingQuickAdd by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf<PendingSharedQuickAdd?>(null) }
    var showCompleted by remember(listId) { mutableStateOf(true) }
    var tagFilter by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf<TodoTagHelper.TagFilter>(TodoTagHelper.TagFilter.All) }
    var viewMode by remember(listId) {
        mutableStateOf(TodoTagHelper.TaskViewMode.fromWire(viewModePrefs.getString("shared:$listId", null)))
    }
    var activeGroupQuickAddId by remember(listId) { mutableStateOf<String?>(null) }
    var groupQuickAddTitle by remember(listId) { mutableStateOf("") }
    var editingTaskId by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf<String?>(null) }
    var pendingDeleteTask by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf<SharedTaskRecord?>(null) }
    var isDeletingTask by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf(false) }
    var showManageDialog by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf(false) }
    var showGroupTagsDialog by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf(false) }
    var optimisticCompletedIds by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf<Set<String>>(emptySet()) }
    var lingeringCompletedIds by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf<Set<String>>(emptySet()) }

    val selectedTag = tagFilter.selectedTagString

    LaunchedEffect(listId) {
        pendingQuickAdd = null
        tagFilter = TodoTagHelper.TagFilter.All
        activeGroupQuickAddId = null
        groupQuickAddTitle = ""
        pendingDeleteTask = null
        optimisticCompletedIds = emptySet()
        lingeringCompletedIds = emptySet()
        repository.refreshSnapshot(listId)
    }

    LaunchedEffect(sharedState.lastErrorMessage) {
        val msg = sharedState.lastErrorMessage ?: return@LaunchedEffect
        snackbarHostState.showSnackbar(msg)
        repository.clearError()
    }

    val membersByUid = remember(snapshot?.members) {
        snapshot?.members.orEmpty().associateBy { it.uid }
    }
    val allTasks = remember(snapshot?.tasks) {
        snapshot?.tasks.orEmpty().filter { it.deletedAt == null && it.value != null }
    }
    val currentGroupTags = remember(snapshot?.list?.groupTags, summary?.groupTags) {
        TodoTagHelper.normalizeGroupTags(snapshot?.list?.groupTags ?: summary?.groupTags.orEmpty())
    }
    val currentListTags = remember(allTasks) {
        TodoTagHelper.tagCountsFromLists(allTasks.map { it.value?.tags.orEmpty() })
    }
    val uncategorizedCount = remember(allTasks, optimisticCompletedIds) {
        allTasks.count { task ->
            task.value?.isCompleted == false &&
                task.id !in optimisticCompletedIds &&
                TodoTagHelper.readTaskTags(task.value?.tags.orEmpty()).isEmpty()
        }
    }
    val selectedTagKey = selectedTag?.let { TodoTagHelper.tagKey(it) }?.takeIf { it.isNotEmpty() }
    val filteredTasks = remember(allTasks, tagFilter, selectedTagKey) {
        when (tagFilter) {
            TodoTagHelper.TagFilter.All -> allTasks
            TodoTagHelper.TagFilter.Uncategorized -> allTasks.filter {
                TodoTagHelper.readTaskTags(it.value?.tags.orEmpty()).isEmpty()
            }
            is TodoTagHelper.TagFilter.Tag -> {
                if (selectedTagKey == null) {
                    allTasks
                } else {
                    allTasks.filter { task ->
                        TodoTagHelper.readTaskTags(task.value?.tags.orEmpty()).any {
                            TodoTagHelper.tagKey(it) == selectedTagKey
                        }
                    }
                }
            }
        }
    }
    val activeTasks = remember(filteredTasks, optimisticCompletedIds, lingeringCompletedIds) {
        filteredTasks.filter { task ->
            val completed = task.value?.isCompleted == true || task.id in optimisticCompletedIds
            !completed || task.id in lingeringCompletedIds
        }
    }
    val completedTasks = remember(filteredTasks, optimisticCompletedIds, lingeringCompletedIds) {
        filteredTasks.filter { task ->
            val completed = task.value?.isCompleted == true || task.id in optimisticCompletedIds
            completed && task.id !in lingeringCompletedIds
        }
    }
    val groupedTagBuckets = remember(viewMode, activeTasks, currentGroupTags, tagFilter) {
        if (viewMode != TodoTagHelper.TaskViewMode.BY_TAG) {
            emptyList()
        } else {
            TodoTagHelper.groupTasksByTag(
                items = activeTasks,
                tagsForItem = { it.value?.tags.orEmpty() },
                groupTags = currentGroupTags,
                tagFilter = tagFilter,
            )
        }
    }

    fun submitSharedQuickAddInput(
        rawInput: String,
        presetTags: List<String>,
        sourceKey: String,
        onSuccess: () -> Unit,
    ) {
        val trimmed = rawInput.trim()
        val uid = sharedState.activeUid ?: return
        if (trimmed.isEmpty() || isSubmittingQuickAdd) return
        val parsed = TodoTagHelper.parseQuickAddTags(trimmed, presetTags)
        if (parsed.title.isEmpty()) return

        val candidate = pendingQuickAdd?.takeIf {
            it.listId == listId &&
                it.sourceKey == sourceKey &&
                it.rawInput == trimmed &&
                it.title == parsed.title &&
                it.uid == uid &&
                it.sessionId == sharedState.activeSessionId
        } ?: PendingSharedQuickAdd(
            listId = listId,
            sourceKey = sourceKey,
            rawInput = trimmed,
            title = parsed.title,
            tags = parsed.tags,
            taskId = UUID.randomUUID().toString().lowercase(),
            mutationId = UUID.randomUUID().toString().lowercase(),
            uid = uid,
            sessionId = sharedState.activeSessionId,
        ).also { pendingQuickAdd = it }

        val value = SharedTaskValue(
            title = candidate.title.take(500),
            status = "notStarted",
            importance = "normal",
            tags = candidate.tags.takeIf { it.isNotEmpty() },
        )
        if (SharedCopyProjection.exceedsPayloadLimit(value)) {
            scope.launch { snackbarHostState.showSnackbar("待办内容超过 32 KB 上限") }
            return
        }

        scope.launch {
            isSubmittingQuickAdd = true
            try {
                repository.mutateTask(
                    listId = listId,
                    taskId = candidate.taskId,
                    expectedVersion = 0,
                    value = value,
                    mutationId = candidate.mutationId,
                    expectedUid = candidate.uid,
                    expectedSessionId = candidate.sessionId,
                )
                if (pendingQuickAdd == candidate) {
                    pendingQuickAdd = null
                    onSuccess()
                }
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            } catch (e: Exception) {
                snackbarHostState.showSnackbar(e.message ?: "添加失败")
            } finally {
                isSubmittingQuickAdd = false
            }
        }
    }

    fun submitQuickAdd() {
        submitSharedQuickAddInput(
            rawInput = quickAddTitle,
            presetTags = selectedTag?.let { listOf(it) }.orEmpty(),
            sourceKey = "main",
        ) {
            quickAddTitle = ""
        }
    }

    Scaffold(
        snackbarHost = { SnackbarHost(snackbarHostState) },
        topBar = {
            TopAppBar(
                navigationIcon = {
                    if (showBackArrow) {
                        IconButton(onClick = onNavigateBack) {
                            Icon(painterResource(R.drawable.ic_arrow_back), contentDescription = "返回")
                        }
                    }
                },
                title = {
                    Column {
                        Text(
                            text = snapshot?.list?.title ?: summary?.title ?: "共享清单",
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val memberCount = snapshot?.members?.count { it.active } ?: summary?.memberCount ?: 1
                        val roleLabel = if ((snapshot?.list?.role ?: summary?.role) == SharedListRole.OWNER) "拥有者" else if ((snapshot?.list?.isAdmin ?: summary?.isAdmin) == true) "管理员" else "协作者"
                        Text(
                            text = "$memberCount 位成员 · $roleLabel",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                },
                actions = {
                    TextButton(onClick = {
                        val next = if (viewMode == TodoTagHelper.TaskViewMode.BY_TAG) {
                            TodoTagHelper.TaskViewMode.FLAT
                        } else {
                            TodoTagHelper.TaskViewMode.BY_TAG
                        }
                        viewMode = next
                        viewModePrefs.edit().putString("shared:$listId", next.wireValue).apply()
                    }) {
                        Text(if (viewMode == TodoTagHelper.TaskViewMode.BY_TAG) "平铺" else "分组")
                    }
                    if (snapshot != null) {
                        TextButton(onClick = { showGroupTagsDialog = true }) {
                            Text("分组标签")
                        }
                    }
                    TextButton(onClick = onOpenSharedHelp) {
                        Text("指南")
                    }
                    IconButton(onClick = { scope.launch { repository.refreshSnapshot(listId) } }) {
                        if (isLoading) {
                            CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                        } else {
                            Icon(painterResource(R.drawable.ic_sync), contentDescription = "刷新")
                        }
                    }
                    IconButton(onClick = { showManageDialog = true }) {
                        Icon(painterResource(R.drawable.ic_share), contentDescription = "成员与共享")
                    }
                },
            )
        },
        bottomBar = {
            if (snapshot != null) {
                Surface(
                    tonalElevation = 3.dp,
                    modifier = Modifier
                        .fillMaxWidth()
                        .navigationBarsPadding()
                        .imePadding(),
                ) {
                    val parsedPreview = remember(quickAddTitle, selectedTag) {
                        TodoTagHelper.parseQuickAddTags(quickAddTitle, selectedTag?.let { listOf(it) }.orEmpty())
                    }
                    val listTagLabels = remember(currentListTags) { currentListTags.map { it.first } }
                    val trailingQuery = remember(quickAddTitle) { TodoTagHelper.detectTrailingTagQuery(quickAddTitle) }
                    val prefixTags = remember(quickAddTitle, trailingQuery) {
                        trailingQuery?.let {
                            TodoTagHelper.parseQuickAddTags(quickAddTitle.substring(0, it.rangeStart)).tags
                        }.orEmpty()
                    }
                    val autocompleteTags = remember(quickAddFocused, trailingQuery, currentGroupTags, listTagLabels, prefixTags) {
                        if (!quickAddFocused || trailingQuery == null) {
                            emptyList()
                        } else {
                            TodoTagHelper.autocompleteCandidates(
                                query = trailingQuery.query,
                                groupTags = currentGroupTags,
                                existingTags = listTagLabels,
                                excludeTags = prefixTags,
                            )
                        }
                    }

                    Column(modifier = Modifier.fillMaxWidth()) {
                        if (autocompleteTags.isNotEmpty()) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState())
                                    .padding(horizontal = 16.dp)
                                    .padding(top = 6.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                autocompleteTags.forEach { candidate ->
                                    val dotColor = tagAccent(candidate)
                                    FilterChip(
                                        selected = false,
                                        onClick = {
                                            quickAddTitle = TodoTagHelper.applyTagAutocomplete(quickAddTitle, candidate)
                                        },
                                        leadingIcon = {
                                            Box(
                                                modifier = Modifier
                                                    .size(8.dp)
                                                    .clip(CircleShape)
                                                    .background(dotColor),
                                            )
                                        },
                                        label = { Text("#$candidate") },
                                    )
                                }
                            }
                        }

                        if (parsedPreview.tags.isNotEmpty() && (quickAddFocused || quickAddTitle.isNotEmpty() || selectedTag != null)) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState())
                                    .padding(horizontal = 16.dp)
                                    .padding(top = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                parsedPreview.tags.take(3).forEach { tag ->
                                    val dotColor = tagAccent(tag)
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                        modifier = Modifier
                                            .clip(CircleShape)
                                            .background(MaterialTheme.colorScheme.primary.copy(alpha = 0.12f))
                                            .padding(horizontal = 8.dp, vertical = 3.dp),
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .size(7.dp)
                                                .clip(CircleShape)
                                                .background(dotColor),
                                        )
                                        Text(
                                            text = "#$tag",
                                            style = MaterialTheme.typography.labelSmall,
                                            color = MaterialTheme.colorScheme.primary,
                                        )
                                    }
                                }
                                if (parsedPreview.tags.size > 3) {
                                    Text(
                                        text = "+${parsedPreview.tags.size - 3}",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            OutlinedTextField(
                                value = quickAddTitle,
                                onValueChange = { quickAddTitle = it },
                                placeholder = { Text("添加共享待办（支持 #标签）…") },
                                singleLine = true,
                                enabled = !isSubmittingQuickAdd,
                                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                                keyboardActions = KeyboardActions(onDone = { submitQuickAdd() }),
                                modifier = Modifier
                                    .weight(1f)
                                    .onFocusChanged { quickAddFocused = it.isFocused },
                            )
                            IconButton(
                                onClick = { onSmart(quickAddTitle, selectedTag) { quickAddTitle = "" } },
                                enabled = !isSubmittingQuickAdd,
                                modifier = Modifier.size(36.dp),
                            ) {
                                Icon(
                                    painter = painterResource(R.drawable.ic_sparkles),
                                    contentDescription = "智能添加",
                                    tint = MaterialTheme.colorScheme.primary,
                                    modifier = Modifier.size(20.dp),
                                )
                            }
                            IconButton(
                                onClick = { submitQuickAdd() },
                                enabled = quickAddTitle.trim().isNotEmpty() && !isSubmittingQuickAdd,
                            ) {
                                if (isSubmittingQuickAdd) {
                                    CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                                } else {
                                    Icon(painterResource(R.drawable.ic_add), contentDescription = "添加")
                                }
                            }
                        }
                    }
                }
            }
        },
    ) { innerPadding ->
        when {
            snapshot == null && isLoading -> {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(innerPadding),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator()
                }
            }
            snapshot == null -> {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(innerPadding)
                        .padding(24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Text("暂无共享清单数据", style = MaterialTheme.typography.titleMedium)
                        OutlinedButton(onClick = { scope.launch { repository.refreshSnapshot(listId, force = true) } }) {
                            Text("重新加载")
                        }
                    }
                }
            }
            else -> {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(innerPadding),
                    contentPadding = PaddingValues(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (showQuickCopyInviteBanner) {
                        item(key = "quick_copy_invite_banner") {
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.65f),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(
                                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.Top,
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                        modifier = Modifier.fillMaxWidth(),
                                    ) {
                                        Text(
                                            text = "已从个人清单复制创建 · 原个人清单保持不变，两份清单各自更新",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onPrimaryContainer,
                                            modifier = Modifier.weight(1f),
                                        )
                                        TextButton(
                                            onClick = onDismissQuickCopyInviteBanner,
                                            contentPadding = PaddingValues(horizontal = 6.dp, vertical = 0.dp),
                                        ) {
                                            Text("关闭", style = MaterialTheme.typography.labelSmall)
                                        }
                                    }
                                    Button(
                                        onClick = {
                                            onDismissQuickCopyInviteBanner()
                                            showManageDialog = true
                                        },
                                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                    ) {
                                        Text("邀请成员", style = MaterialTheme.typography.labelMedium)
                                    }
                                }
                            }
                        }
                    }

                    item(key = "shared_notice_card") {
                        val activeMembers = snapshot.members.filter { it.active }
                        val visibleMembers = activeMembers.take(4)
                        val extraCount = (activeMembers.size - visibleMembers.size).coerceAtLeast(0)
                        val ringColor = MaterialTheme.colorScheme.surfaceVariant

                        Surface(
                            shape = RoundedCornerShape(14.dp),
                            color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    visibleMembers.forEachIndexed { idx, member ->
                                        val memberLabel = member.displayName?.takeIf { it.isNotBlank() } ?: member.uid.take(8)
                                        AndroidMemberAvatar(
                                            displayName = memberLabel,
                                            uid = member.uid,
                                            size = 28.dp,
                                            avatarUrl = member.avatarUrl,
                                            borderColor = ringColor,
                                            modifier = if (idx > 0) Modifier.offset(x = (-8 * idx).dp) else Modifier,
                                        )
                                    }
                                    if (extraCount > 0) {
                                        Box(
                                            contentAlignment = Alignment.Center,
                                            modifier = Modifier
                                                .offset(x = (-8 * visibleMembers.size).dp)
                                                .size(28.dp)
                                                .clip(CircleShape)
                                                .background(MaterialTheme.colorScheme.surface)
                                                .border(1.5.dp, ringColor, CircleShape),
                                        ) {
                                            Text(
                                                text = "+$extraCount",
                                                style = MaterialTheme.typography.labelSmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                        }
                                    }
                                }
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = if (snapshot.list.role == SharedListRole.OWNER) "拥有者 · ${activeMembers.size} 位成员" else if (snapshot.list.isAdmin) "管理员 · ${activeMembers.size} 位成员" else "协作者 · ${activeMembers.size} 位成员",
                                        style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                                    )
                                    Text(
                                        text = if (activeMembers.size == 1) "分享链接邀请伙伴一起推进待办" else "成员共享待办进展与完成状态",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                FilledTonalButton(
                                    onClick = { showManageDialog = true },
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                ) {
                                    Text("管理与分享", style = MaterialTheme.typography.labelMedium)
                                }
                            }
                        }
                    }

                    if (currentListTags.isNotEmpty() || currentGroupTags.isNotEmpty() || tagFilter != TodoTagHelper.TagFilter.All) {
                        item(key = "shared_tag_filter") {
                            val chipsToRender = remember(currentListTags, selectedTag, selectedTagKey) {
                                if (
                                    selectedTag != null &&
                                    selectedTagKey != null &&
                                    currentListTags.none { TodoTagHelper.tagKey(it.first) == selectedTagKey }
                                ) {
                                    listOf(selectedTag to 0) + currentListTags
                                } else {
                                    currentListTags
                                }
                            }
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                FilterChip(
                                    selected = tagFilter == TodoTagHelper.TagFilter.All,
                                    onClick = { tagFilter = TodoTagHelper.TagFilter.All },
                                    label = { Text("全部") },
                                )
                                if (uncategorizedCount > 0 || tagFilter == TodoTagHelper.TagFilter.Uncategorized) {
                                    FilterChip(
                                        selected = tagFilter == TodoTagHelper.TagFilter.Uncategorized,
                                        onClick = {
                                            tagFilter = if (tagFilter == TodoTagHelper.TagFilter.Uncategorized) {
                                                TodoTagHelper.TagFilter.All
                                            } else {
                                                TodoTagHelper.TagFilter.Uncategorized
                                            }
                                        },
                                        label = { Text("未分类 $uncategorizedCount") },
                                    )
                                }
                                chipsToRender.forEach { (tag, count) ->
                                    val isSelected = selectedTagKey != null && TodoTagHelper.tagKey(tag) == selectedTagKey
                                    val dotColor = tagAccent(tag)
                                    FilterChip(
                                        selected = isSelected,
                                        onClick = {
                                            tagFilter = if (isSelected) {
                                                TodoTagHelper.TagFilter.All
                                            } else {
                                                TodoTagHelper.TagFilter.Tag(tag)
                                            }
                                        },
                                        leadingIcon = {
                                            Box(
                                                modifier = Modifier
                                                    .size(8.dp)
                                                    .clip(CircleShape)
                                                    .background(dotColor),
                                            )
                                        },
                                        label = { Text("#$tag $count") },
                                    )
                                }
                            }
                        }
                    }

                    if (groupedTagBuckets.isEmpty() && activeTasks.isEmpty() && completedTasks.isEmpty()) {
                        item(key = "empty_shared_tasks") {
                            Surface(
                                shape = RoundedCornerShape(14.dp),
                                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 12.dp),
                            ) {
                                if (tagFilter != TodoTagHelper.TagFilter.All) {
                                    Column(
                                        modifier = Modifier.padding(18.dp),
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Text(
                                            text = when (tagFilter) {
                                                TodoTagHelper.TagFilter.Uncategorized -> "「未分类」下暂无待办"
                                                else -> "标签「#${selectedTag.orEmpty()}」下暂无待办"
                                            },
                                            style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                                        )
                                        Text(
                                            text = "清除标签筛选，或在下方直接新建带该标签的共享待办",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                        OutlinedButton(onClick = { tagFilter = TodoTagHelper.TagFilter.All }) {
                                            Text("清除标签筛选")
                                        }
                                    }
                                } else {
                                    Column(
                                        modifier = Modifier.padding(18.dp),
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Text(
                                            text = "共享清单已就绪",
                                            style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                                        )
                                        Text(
                                            text = "① 在下方输入第一条项目待办 · ② 点击上方「邀请成员」复制链接发给伙伴 · ③ 对方加入即可共同勾选完成。",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            OutlinedButton(onClick = { showManageDialog = true }) {
                                                Text("生成邀请链接")
                                            }
                                            TextButton(onClick = onOpenSharedHelp) {
                                                Text("查看指南")
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    } else {
                        if (viewMode == TodoTagHelper.TaskViewMode.BY_TAG && groupedTagBuckets.isNotEmpty()) {
                            groupedTagBuckets.forEach { bucket ->
                                item(key = "shared_group_${bucket.id}") {
                                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 4.dp, vertical = 2.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            bucket.tag?.let { groupTag ->
                                                Box(
                                                    modifier = Modifier
                                                        .size(8.dp)
                                                        .clip(CircleShape)
                                                        .background(tagAccent(groupTag)),
                                                )
                                            }
                                            Text(
                                                text = bucket.label,
                                                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                                                modifier = Modifier.weight(1f, fill = false),
                                            )
                                            Text(
                                                text = "${bucket.items.size}",
                                                style = MaterialTheme.typography.labelMedium,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                            if (bucket.isPinned) {
                                                Surface(
                                                    color = MaterialTheme.colorScheme.primary.copy(alpha = 0.12f),
                                                    shape = CircleShape,
                                                ) {
                                                    Text(
                                                        text = "置顶",
                                                        style = MaterialTheme.typography.labelSmall,
                                                        color = MaterialTheme.colorScheme.primary,
                                                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp),
                                                    )
                                                }
                                            }
                                            Spacer(Modifier.weight(1f))
                                            TextButton(onClick = {
                                                if (activeGroupQuickAddId == bucket.id) {
                                                    activeGroupQuickAddId = null
                                                    groupQuickAddTitle = ""
                                                } else {
                                                    activeGroupQuickAddId = bucket.id
                                                    groupQuickAddTitle = ""
                                                }
                                            }) {
                                                Text("+ 在此分组新建", style = MaterialTheme.typography.labelMedium)
                                            }
                                        }

                                        if (activeGroupQuickAddId == bucket.id) {
                                            Row(
                                                modifier = Modifier.fillMaxWidth(),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                            ) {
                                                OutlinedTextField(
                                                    value = groupQuickAddTitle,
                                                    onValueChange = { groupQuickAddTitle = it },
                                                    placeholder = { Text(bucket.tag?.let { "添加到 #$it…" } ?: "添加未分类共享待办…") },
                                                    singleLine = true,
                                                    enabled = !isSubmittingQuickAdd,
                                                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                                                    keyboardActions = KeyboardActions(onDone = {
                                                        submitSharedQuickAddInput(
                                                            rawInput = groupQuickAddTitle,
                                                            presetTags = bucket.tag?.let { listOf(it) }.orEmpty(),
                                                            sourceKey = "group:${bucket.id}",
                                                        ) {
                                                            groupQuickAddTitle = ""
                                                        }
                                                    }),
                                                    modifier = Modifier.weight(1f),
                                                )
                                                IconButton(
                                                    onClick = { onSmart(groupQuickAddTitle, bucket.tag) { groupQuickAddTitle = "" } },
                                                    enabled = !isSubmittingQuickAdd,
                                                    modifier = Modifier.size(36.dp),
                                                ) {
                                                    Icon(
                                                        painter = painterResource(R.drawable.ic_sparkles),
                                                        contentDescription = "智能添加",
                                                        tint = MaterialTheme.colorScheme.primary,
                                                        modifier = Modifier.size(20.dp),
                                                    )
                                                }
                                                Button(
                                                    enabled = groupQuickAddTitle.trim().isNotEmpty() && !isSubmittingQuickAdd,
                                                    onClick = {
                                                        submitSharedQuickAddInput(
                                                            rawInput = groupQuickAddTitle,
                                                            presetTags = bucket.tag?.let { listOf(it) }.orEmpty(),
                                                            sourceKey = "group:${bucket.id}",
                                                        ) {
                                                            groupQuickAddTitle = ""
                                                        }
                                                    },
                                                ) {
                                                    Text("添加")
                                                }
                                            }
                                        }
                                    }
                                }

                                if (bucket.items.isEmpty()) {
                                    item(key = "shared_group_empty_${bucket.id}") {
                                        Text(
                                            text = "暂无进行中待办，点击「在此分组新建」可直接归档到此分组。",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                                        )
                                    }
                                } else {
                                    items(bucket.items, key = { it.id }) { task ->
                                        val canDelete = snapshot.list.canDeleteTask(task, sharedState.activeUid)
                                        val isVisuallyCompleted = (task.value?.isCompleted == true) ||
                                            (task.id in optimisticCompletedIds) ||
                                            (task.id in lingeringCompletedIds)
                                        SwipeToDeleteContainer(
                                            enabled = canDelete && !isDeletingTask,
                                            onRequestDelete = { pendingDeleteTask = task },
                                            modifier = Modifier.animateItem(),
                                        ) {
                                            SharedTaskCard(
                                                task = task,
                                                membersByUid = membersByUid,
                                                completedOverride = isVisuallyCompleted,
                                                onToggleComplete = {
                                                    val valNow = task.value ?: return@SharedTaskCard
                                                    if (task.id in lingeringCompletedIds) {
                                                        lingeringCompletedIds = lingeringCompletedIds - task.id
                                                        optimisticCompletedIds = optimisticCompletedIds - task.id
                                                        return@SharedTaskCard
                                                    }
                                                    val toggled = valNow.copy(status = "completed")
                                                    optimisticCompletedIds = optimisticCompletedIds + task.id
                                                    lingeringCompletedIds = lingeringCompletedIds + task.id
                                                    scope.launch {
                                                        launch {
                                                            delay(340)
                                                            lingeringCompletedIds = lingeringCompletedIds - task.id
                                                        }
                                                        try {
                                                            repository.mutateTask(
                                                                listId = listId,
                                                                taskId = task.id,
                                                                expectedVersion = task.version,
                                                                value = toggled,
                                                                allowVersionConflictQuickRetry = true,
                                                            )
                                                            optimisticCompletedIds = optimisticCompletedIds - task.id
                                                        } catch (e: Exception) {
                                                            optimisticCompletedIds = optimisticCompletedIds - task.id
                                                            lingeringCompletedIds = lingeringCompletedIds - task.id
                                                            snackbarHostState.showSnackbar(e.message ?: "更新失败")
                                                        }
                                                    }
                                                },
                                                onToggleImportant = {
                                                    val valNow = task.value ?: return@SharedTaskCard
                                                    val toggled = valNow.copy(importance = if (valNow.isImportant) "normal" else "high")
                                                    scope.launch {
                                                        try {
                                                            repository.mutateTask(
                                                                listId = listId,
                                                                taskId = task.id,
                                                                expectedVersion = task.version,
                                                                value = toggled,
                                                            )
                                                        } catch (e: Exception) {
                                                            snackbarHostState.showSnackbar(e.message ?: "更新失败")
                                                        }
                                                    }
                                                },
                                                onClickTag = { tag ->
                                                    val same = selectedTag != null &&
                                                        TodoTagHelper.tagKey(selectedTag) == TodoTagHelper.tagKey(tag)
                                                    tagFilter = if (same) TodoTagHelper.TagFilter.All else TodoTagHelper.TagFilter.Tag(tag)
                                                },
                                                onClick = { editingTaskId = task.id },
                                            )
                                        }
                                    }
                                }
                            }
                        } else {
                            items(activeTasks, key = { it.id }) { task ->
                            val canDelete = snapshot.list.canDeleteTask(task, sharedState.activeUid)
                            val isVisuallyCompleted = (task.value?.isCompleted == true) ||
                                (task.id in optimisticCompletedIds) ||
                                (task.id in lingeringCompletedIds)
                            SwipeToDeleteContainer(
                                enabled = canDelete && !isDeletingTask,
                                onRequestDelete = { pendingDeleteTask = task },
                                modifier = Modifier.animateItem(),
                            ) {
                                SharedTaskCard(
                                    task = task,
                                    membersByUid = membersByUid,
                                    completedOverride = isVisuallyCompleted,
                                    onToggleComplete = {
                                        val valNow = task.value ?: return@SharedTaskCard
                                        if (task.id in lingeringCompletedIds) {
                                            lingeringCompletedIds = lingeringCompletedIds - task.id
                                            optimisticCompletedIds = optimisticCompletedIds - task.id
                                            return@SharedTaskCard
                                        }
                                        val toggled = valNow.copy(status = "completed")
                                        optimisticCompletedIds = optimisticCompletedIds + task.id
                                        lingeringCompletedIds = lingeringCompletedIds + task.id
                                        scope.launch {
                                            launch {
                                                delay(340)
                                                lingeringCompletedIds = lingeringCompletedIds - task.id
                                            }
                                            try {
                                                repository.mutateTask(
                                                    listId = listId,
                                                    taskId = task.id,
                                                    expectedVersion = task.version,
                                                    value = toggled,
                                                    allowVersionConflictQuickRetry = true,
                                                )
                                                optimisticCompletedIds = optimisticCompletedIds - task.id
                                            } catch (e: Exception) {
                                                optimisticCompletedIds = optimisticCompletedIds - task.id
                                                lingeringCompletedIds = lingeringCompletedIds - task.id
                                                snackbarHostState.showSnackbar(e.message ?: "更新失败")
                                            }
                                        }
                                    },
                                    onToggleImportant = {
                                        val valNow = task.value ?: return@SharedTaskCard
                                        val toggled = valNow.copy(importance = if (valNow.isImportant) "normal" else "high")
                                        scope.launch {
                                            try {
                                                repository.mutateTask(
                                                    listId = listId,
                                                    taskId = task.id,
                                                    expectedVersion = task.version,
                                                    value = toggled,
                                                )
                                            } catch (e: Exception) {
                                                snackbarHostState.showSnackbar(e.message ?: "更新失败")
                                            }
                                        }
                                    },
                                    onClickTag = { tag ->
                                        val same = selectedTag != null &&
                                            TodoTagHelper.tagKey(selectedTag) == TodoTagHelper.tagKey(tag)
                                        tagFilter = if (same) TodoTagHelper.TagFilter.All else TodoTagHelper.TagFilter.Tag(tag)
                                    },
                                    onClick = { editingTaskId = task.id },
                                )
                            }
                        }
                        }

                        if (completedTasks.isNotEmpty()) {
                            item(key = "completed_header") {
                                CompletedSectionToggleHeader(
                                    count = completedTasks.size,
                                    expanded = showCompleted,
                                    onToggle = { showCompleted = !showCompleted },
                                )
                            }
                            if (showCompleted) {
                                items(completedTasks, key = { it.id }) { task ->
                                    val canDelete = snapshot.list.canDeleteTask(task, sharedState.activeUid)
                                    SwipeToDeleteContainer(
                                        enabled = canDelete && !isDeletingTask,
                                        onRequestDelete = { pendingDeleteTask = task },
                                        modifier = Modifier.animateItem(),
                                    ) {
                                        SharedTaskCard(
                                            task = task,
                                            membersByUid = membersByUid,
                                            onToggleComplete = {
                                                val valNow = task.value ?: return@SharedTaskCard
                                                val toggled = valNow.copy(status = "notStarted")
                                                scope.launch {
                                                    try {
                                                        repository.mutateTask(
                                                            listId = listId,
                                                            taskId = task.id,
                                                            expectedVersion = task.version,
                                                            value = toggled,
                                                            allowVersionConflictQuickRetry = true,
                                                        )
                                                    } catch (e: Exception) {
                                                        snackbarHostState.showSnackbar(e.message ?: "更新失败")
                                                    }
                                                }
                                            },
                                            onToggleImportant = {
                                                val valNow = task.value ?: return@SharedTaskCard
                                                val toggled = valNow.copy(importance = if (valNow.isImportant) "normal" else "high")
                                                scope.launch {
                                                    try {
                                                        repository.mutateTask(
                                                            listId = listId,
                                                            taskId = task.id,
                                                            expectedVersion = task.version,
                                                            value = toggled,
                                                        )
                                                    } catch (e: Exception) {
                                                        snackbarHostState.showSnackbar(e.message ?: "更新失败")
                                                    }
                                                }
                                            },
                                            onClickTag = { tag ->
                                                val same = selectedTag != null &&
                                                    TodoTagHelper.tagKey(selectedTag) == TodoTagHelper.tagKey(tag)
                                                tagFilter = if (same) TodoTagHelper.TagFilter.All else TodoTagHelper.TagFilter.Tag(tag)
                                            },
                                            onClick = { editingTaskId = task.id },
                                        )
                                    }
                                }
                            }
                        }
                    }

                    item { Spacer(Modifier.height(12.dp)) }
                }
            }
        }
    }

    val editingTask = editingTaskId?.let { tid -> snapshot?.tasks?.firstOrNull { it.id == tid } }
    if (editingTask != null && snapshot != null) {
        key(listId, editingTask.id, sharedState.activeUid, sharedState.activeSessionId) {
            SharedTaskDetailSheet(
                listId = listId,
                task = editingTask,
                snapshot = snapshot,
                sharedState = sharedState,
                repository = repository,
                availableTags = currentListTags.map { it.first },
                saveScope = scope,
                onDismiss = { editingTaskId = null },
            )
        }
    }

    if (showManageDialog && snapshot != null) {
        ShareManageDialog(
            listId = listId,
            snapshot = snapshot,
            sharedState = sharedState,
            repository = repository,
            onDismiss = { showManageDialog = false },
        )
    }

    if (showGroupTagsDialog && snapshot != null) {
        SharedGroupTagsDialog(
            listId = listId,
            snapshot = snapshot,
            repository = repository,
            onDismiss = { showGroupTagsDialog = false },
        )
    }

    pendingDeleteTask?.let { target ->
        AlertDialog(
            onDismissRequest = { if (!isDeletingTask) pendingDeleteTask = null },
            title = { Text("删除这条共享待办？") },
            text = { Text("删除「${target.value?.title ?: "这条待办"}」后，所有成员都将同步移除且无法撤销。") },
            confirmButton = {
                TextButton(
                    enabled = !isDeletingTask,
                    onClick = {
                        scope.launch {
                            isDeletingTask = true
                            try {
                                repository.mutateTask(
                                    listId = listId,
                                    taskId = target.id,
                                    expectedVersion = target.version,
                                    value = null,
                                )
                                if (editingTaskId == target.id) {
                                    editingTaskId = null
                                }
                                pendingDeleteTask = null
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            } catch (e: Exception) {
                                pendingDeleteTask = null
                                snackbarHostState.showSnackbar(e.message ?: "删除失败")
                            } finally {
                                isDeletingTask = false
                            }
                        }
                    },
                ) {
                    Text(
                        text = if (isDeletingTask) "删除中…" else "删除",
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            },
            dismissButton = {
                TextButton(
                    enabled = !isDeletingTask,
                    onClick = { pendingDeleteTask = null },
                ) {
                    Text("取消")
                }
            },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SharedTaskCard(
    task: SharedTaskRecord,
    membersByUid: Map<String, SharedListMember>,
    completedOverride: Boolean? = null,
    onToggleComplete: () -> Unit,
    onToggleImportant: () -> Unit,
    onClick: () -> Unit,
    onClickTag: ((String) -> Unit)? = null,
) {
    val value = task.value ?: return
    val completed = completedOverride ?: value.isCompleted
    val important = value.isImportant
    val checklistTotal = value.checklistItems?.size ?: 0
    val checklistDone = value.checklistItems?.count { it.isChecked } ?: 0
    val taskTags = remember(task.id, task.version) {
        TodoTagHelper.readTaskTags(value.tags.orEmpty())
    }
    val assigneeUid = value.assigneeUid
    val assigneeMember = assigneeUid?.let { uid -> membersByUid[uid] }
    val assigneeName = assigneeUid?.let { uid ->
        assigneeMember?.displayName?.takeIf { it.isNotBlank() } ?: uid.take(8)
    }
    val dueDisplay = TodoDateUtils.formatDueDisplay(value.dueDateKey)
    val actorUid = if (completed) (task.completedByUid ?: task.updatedByUid) else task.updatedByUid
    val actorName = membersByUid[actorUid]?.displayName?.takeIf { it.isNotBlank() } ?: actorUid.take(8)

    TaskCardShell(
        title = value.title,
        completed = completed,
        important = important,
        checkContentDescription = if (completed) "标记为未完成" else "标记为已完成",
        onToggleComplete = onToggleComplete,
        onToggleImportant = onToggleImportant,
        onClick = onClick,
        hasMeta = true,
        metaContent = {
            if (assigneeUid != null && assigneeName != null) {
                Surface(
                    color = MaterialTheme.colorScheme.primary.copy(alpha = 0.1f),
                    shape = CircleShape,
                ) {
                    Row(
                        modifier = Modifier.padding(start = 2.dp, end = 7.dp, top = 2.dp, bottom = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        AndroidMemberAvatar(
                            displayName = assigneeName,
                            uid = assigneeUid,
                            size = 16.dp,
                            avatarUrl = assigneeMember?.avatarUrl,
                        )
                        Text(
                            text = assigneeName,
                            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                            color = MaterialTheme.colorScheme.primary,
                        )
                    }
                }
            }
            dueDisplay?.let { due ->
                val dueColor = when {
                    completed -> MaterialTheme.colorScheme.onSurfaceVariant
                    due.tone == DueTone.OVERDUE -> MaterialTheme.colorScheme.error
                    due.tone == DueTone.TODAY -> MaterialTheme.colorScheme.primary
                    else -> MaterialTheme.colorScheme.onSurfaceVariant
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                    Icon(
                        painter = painterResource(R.drawable.ic_calendar),
                        contentDescription = null,
                        modifier = Modifier.size(12.dp),
                        tint = dueColor,
                    )
                    Text(
                        text = due.label,
                        style = MaterialTheme.typography.labelSmall,
                        color = dueColor,
                    )
                }
            }
            if (checklistTotal > 0) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                    Icon(
                        painter = painterResource(R.drawable.ic_checklist),
                        contentDescription = null,
                        modifier = Modifier.size(12.dp),
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Text(
                        text = "$checklistDone/$checklistTotal",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            if (!value.body?.content.isNullOrBlank()) {
                Icon(
                    painter = painterResource(R.drawable.ic_notes),
                    contentDescription = "有备注",
                    modifier = Modifier.size(12.dp),
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            taskTags.take(3).forEach { tag ->
                TaskTagChip(
                    tag = tag,
                    dotColor = tagAccent(tag),
                    onClick = if (onClickTag != null) {
                        { onClickTag(tag) }
                    } else {
                        null
                    },
                )
            }
            if (taskTags.size > 3) {
                Text(
                    text = "+${taskTags.size - 3}",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Text(
                text = if (completed) "$actorName 完成" else "$actorName 更新",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.75f),
            )
        },
    )
}
