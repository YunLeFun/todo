package `fun`.yunle.todo.ui.shared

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
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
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
import `fun`.yunle.todo.data.model.TodoCategoryHelper
import `fun`.yunle.todo.data.shared.SharedCopyProjection
import `fun`.yunle.todo.data.shared.SharedListMember
import `fun`.yunle.todo.data.shared.SharedListRole
import `fun`.yunle.todo.data.shared.SharedListsRepository
import `fun`.yunle.todo.data.shared.SharedListsUiState
import `fun`.yunle.todo.data.shared.SharedTaskRecord
import `fun`.yunle.todo.data.shared.SharedTaskValue
import `fun`.yunle.todo.ui.theme.ImportantAmber
import kotlinx.coroutines.launch
import java.util.UUID

private data class PendingSharedQuickAdd(
    val listId: String,
    val title: String,
    val categories: List<String> = emptyList(),
    val taskId: String,
    val mutationId: String,
    val uid: String,
    val sessionId: String?,
)

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun SharedListPane(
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

    val summary = sharedState.lists.firstOrNull { it.id == listId }
    val snapshot = sharedState.snapshotsByListId[listId]
    val isLoading = listId in sharedState.loadingSnapshotIds

    var quickAddTitle by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf("") }
    var isSubmittingQuickAdd by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf(false) }
    var pendingQuickAdd by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf<PendingSharedQuickAdd?>(null) }
    var showCompleted by remember(listId) { mutableStateOf(true) }
    var selectedCategory by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf<String?>(null) }
    var editingTaskId by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf<String?>(null) }
    var showManageDialog by remember(listId, sharedState.activeUid, sharedState.activeSessionId) { mutableStateOf(false) }

    LaunchedEffect(listId) {
        pendingQuickAdd = null
        selectedCategory = null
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
    val currentListCategories = remember(allTasks) {
        TodoCategoryHelper.categoryCountsFromLists(allTasks.map { it.value?.categories.orEmpty() })
    }
    val selectedCategoryKey = selectedCategory?.let { TodoCategoryHelper.tagKey(it) }?.takeIf { it.isNotEmpty() }
    val filteredTasks = remember(allTasks, selectedCategoryKey) {
        if (selectedCategoryKey == null) {
            allTasks
        } else {
            allTasks.filter { task ->
                TodoCategoryHelper.readTaskCategories(task.value?.categories.orEmpty()).any {
                    TodoCategoryHelper.tagKey(it) == selectedCategoryKey
                }
            }
        }
    }
    val activeTasks = remember(filteredTasks) {
        filteredTasks.filter { it.value?.isCompleted == false }
    }
    val completedTasks = remember(filteredTasks) {
        filteredTasks.filter { it.value?.isCompleted == true }
    }

    fun submitQuickAdd() {
        val trimmed = quickAddTitle.trim()
        val uid = sharedState.activeUid ?: return
        if (trimmed.isEmpty() || isSubmittingQuickAdd) return

        val candidate = pendingQuickAdd?.takeIf {
            it.listId == listId &&
                it.title == trimmed &&
                it.uid == uid &&
                it.sessionId == sharedState.activeSessionId
        } ?: PendingSharedQuickAdd(
            listId = listId,
            title = trimmed,
            categories = selectedCategory?.let {
                TodoCategoryHelper.normalize(listOf(it), TodoCategoryHelper.MAX_COUNT, TodoCategoryHelper.MAX_LENGTH)
            }.orEmpty(),
            taskId = UUID.randomUUID().toString().lowercase(),
            mutationId = UUID.randomUUID().toString().lowercase(),
            uid = uid,
            sessionId = sharedState.activeSessionId,
        ).also { pendingQuickAdd = it }

        val value = SharedTaskValue(
            title = trimmed.take(500),
            status = "notStarted",
            importance = "normal",
            categories = candidate.categories.takeIf { it.isNotEmpty() },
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
                    quickAddTitle = ""
                }
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            } catch (e: Exception) {
                snackbarHostState.showSnackbar(e.message ?: "添加失败")
            } finally {
                isSubmittingQuickAdd = false
            }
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
                        val roleLabel = if ((snapshot?.list?.role ?: summary?.role) == SharedListRole.OWNER) "拥有者" else "协作者"
                        Text(
                            text = "$memberCount 位成员 · $roleLabel",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                },
                actions = {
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
                    Column(modifier = Modifier.fillMaxWidth()) {
                        if (selectedCategory != null) {
                            val dotColor = Color(TodoCategoryHelper.accentColorHex(selectedCategory!!))
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp)
                                    .padding(top = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(8.dp)
                                        .clip(CircleShape)
                                        .background(dotColor),
                                )
                                Text(
                                    text = "新建待办将自动附带 #$selectedCategory",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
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
                                placeholder = { Text("添加共享待办…") },
                                singleLine = true,
                                enabled = !isSubmittingQuickAdd,
                                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                                keyboardActions = KeyboardActions(onDone = { submitQuickAdd() }),
                                modifier = Modifier.weight(1f),
                            )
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
                                        text = if (snapshot.list.role == SharedListRole.OWNER) "拥有者 · ${activeMembers.size} 位成员" else "协作者 · ${activeMembers.size} 位成员",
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

                    if (currentListCategories.isNotEmpty() || selectedCategoryKey != null) {
                        item(key = "shared_category_filter") {
                            val chipsToRender = remember(currentListCategories, selectedCategory, selectedCategoryKey) {
                                if (
                                    selectedCategory != null &&
                                    selectedCategoryKey != null &&
                                    currentListCategories.none { TodoCategoryHelper.tagKey(it.first) == selectedCategoryKey }
                                ) {
                                    listOf(selectedCategory!! to 0) + currentListCategories
                                } else {
                                    currentListCategories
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
                                    selected = selectedCategoryKey == null,
                                    onClick = { selectedCategory = null },
                                    label = { Text("全部") },
                                )
                                chipsToRender.forEach { (tag, count) ->
                                    val isSelected = selectedCategoryKey != null && TodoCategoryHelper.tagKey(tag) == selectedCategoryKey
                                    val dotColor = Color(TodoCategoryHelper.accentColorHex(tag))
                                    FilterChip(
                                        selected = isSelected,
                                        onClick = { selectedCategory = if (isSelected) null else tag },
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

                    if (activeTasks.isEmpty() && completedTasks.isEmpty()) {
                        item(key = "empty_shared_tasks") {
                            Surface(
                                shape = RoundedCornerShape(14.dp),
                                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 12.dp),
                            ) {
                                if (selectedCategory != null) {
                                    Column(
                                        modifier = Modifier.padding(18.dp),
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Text(
                                            text = "标签「#$selectedCategory」下暂无待办",
                                            style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                                        )
                                        Text(
                                            text = "清除标签筛选，或在下方直接新建带该标签的共享待办",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                        OutlinedButton(onClick = { selectedCategory = null }) {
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
                        items(activeTasks, key = { it.id }) { task ->
                            SharedTaskCard(
                                task = task,
                                membersByUid = membersByUid,
                                onToggleComplete = {
                                    val valNow = task.value ?: return@SharedTaskCard
                                    val toggled = valNow.copy(status = if (valNow.isCompleted) "notStarted" else "completed")
                                    scope.launch {
                                        try {
                                            repository.mutateTask(
                                                listId = listId,
                                                taskId = task.id,
                                                expectedVersion = task.version,
                                                value = toggled,
                                                allowVersionConflictQuickRetry = true,
                                            )
                                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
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
                                onClickCategory = { tag ->
                                    val same = selectedCategory != null &&
                                        TodoCategoryHelper.tagKey(selectedCategory!!) == TodoCategoryHelper.tagKey(tag)
                                    selectedCategory = if (same) null else tag
                                },
                                onClick = { editingTaskId = task.id },
                            )
                        }

                        if (completedTasks.isNotEmpty()) {
                            item(key = "completed_header") {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable { showCompleted = !showCompleted }
                                        .padding(vertical = 6.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Icon(
                                        painter = painterResource(
                                            if (showCompleted) R.drawable.ic_chevron_down else R.drawable.ic_chevron_right,
                                        ),
                                        contentDescription = null,
                                        modifier = Modifier.size(16.dp),
                                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                    Text(
                                        text = "已完成 (${completedTasks.size})",
                                        style = MaterialTheme.typography.titleSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                            if (showCompleted) {
                                items(completedTasks, key = { it.id }) { task ->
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
                                        onClickCategory = { tag ->
                                            val same = selectedCategory != null &&
                                                TodoCategoryHelper.tagKey(selectedCategory!!) == TodoCategoryHelper.tagKey(tag)
                                            selectedCategory = if (same) null else tag
                                        },
                                        onClick = { editingTaskId = task.id },
                                    )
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
        SharedTaskDetailSheet(
            listId = listId,
            task = editingTask,
            snapshot = snapshot,
            sharedState = sharedState,
            repository = repository,
            availableCategories = currentListCategories.map { it.first },
            onDismiss = { editingTaskId = null },
        )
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
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SharedTaskCard(
    task: SharedTaskRecord,
    membersByUid: Map<String, SharedListMember>,
    onToggleComplete: () -> Unit,
    onToggleImportant: () -> Unit,
    onClick: () -> Unit,
    onClickCategory: ((String) -> Unit)? = null,
) {
    val value = task.value ?: return
    val completed = value.isCompleted
    val important = value.isImportant
    val checklistTotal = value.checklistItems?.size ?: 0
    val checklistDone = value.checklistItems?.count { it.isChecked } ?: 0
    val taskCategories = remember(task.id, task.version) {
        TodoCategoryHelper.readTaskCategories(value.categories.orEmpty())
    }
    val assigneeUid = value.assigneeUid
    val assigneeName = assigneeUid?.let { uid ->
        membersByUid[uid]?.displayName?.takeIf { it.isNotBlank() } ?: uid.take(8)
    }
    val dueDisplay = TodoDateUtils.formatDueDisplay(value.dueDateKey)
    val actorUid = if (completed) (task.completedByUid ?: task.updatedByUid) else task.updatedByUid
    val actorName = membersByUid[actorUid]?.displayName?.takeIf { it.isNotBlank() } ?: actorUid.take(8)

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.65f)),
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 10.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onToggleComplete) {
                Icon(
                    painter = painterResource(
                        if (completed) R.drawable.ic_checkbox_checked else R.drawable.ic_checkbox_unchecked,
                    ),
                    contentDescription = if (completed) "标记为未完成" else "标记为已完成",
                    tint = if (completed) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            Column(
                modifier = Modifier
                    .weight(1f)
                    .padding(horizontal = 4.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = value.title,
                    style = MaterialTheme.typography.bodyLarge.copy(
                        fontWeight = FontWeight.Medium,
                        textDecoration = if (completed) TextDecoration.LineThrough else TextDecoration.None,
                    ),
                    color = if (completed) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )

                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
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
                        val dueColor = when (due.tone) {
                            DueTone.OVERDUE -> MaterialTheme.colorScheme.error
                            DueTone.TODAY -> MaterialTheme.colorScheme.primary
                            DueTone.TOMORROW, DueTone.UPCOMING -> MaterialTheme.colorScheme.onSurfaceVariant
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
                    taskCategories.take(3).forEach { tag ->
                        val dotColor = Color(TodoCategoryHelper.accentColorHex(tag))
                        Surface(
                            shape = RoundedCornerShape(999.dp),
                            color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.72f),
                            modifier = if (onClickCategory != null) {
                                Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .clickable { onClickCategory(tag) }
                            } else {
                                Modifier
                            },
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(dotColor),
                                )
                                Text(
                                    text = "#$tag",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                    if (taskCategories.size > 3) {
                        Text(
                            text = "+${taskCategories.size - 3}",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Text(
                        text = if (completed) "$actorName 完成" else "$actorName 更新",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.75f),
                    )
                }
            }

            IconButton(onClick = onToggleImportant) {
                Icon(
                    painter = painterResource(if (important) R.drawable.ic_star else R.drawable.ic_star_outline),
                    contentDescription = if (important) "取消重要" else "设为重要",
                    tint = if (important) ImportantAmber else MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}
