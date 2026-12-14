package `fun`.yunle.todo.ui

import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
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
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.R
import `fun`.yunle.todo.auth.AuthSnapshot
import `fun`.yunle.todo.auth.AuthStatus
import `fun`.yunle.todo.data.SyncUiState
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.model.TodoListGroupRef
import `fun`.yunle.todo.data.shared.SharedListRole
import `fun`.yunle.todo.data.shared.SharedListSummary
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.ui.theme.ImportantAmber
import java.time.LocalDate

private data class ListGroupBucket(
    val group: TodoListGroupRef,
    val lists: List<TodoListItem>,
)

private data class SmartViewItem(
    val key: String,
    val label: String,
    @DrawableRes val iconRes: Int,
    val count: Int,
    val accentColor: Color,
    val selected: Boolean,
)

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun ListsOverviewPane(
    lists: List<TodoListItem>,
    tasks: List<TodoTaskItem>,
    activeFilter: TodoFilter,
    today: LocalDate,
    authSnapshot: AuthSnapshot,
    syncState: SyncUiState,
    activeUid: String,
    pendingMutationCount: Int,
    deferredTaskErrors: Map<String, String> = emptyMap(),
    isSidebarMode: Boolean,
    onSelectFilter: (String) -> Unit,
    onCreateList: () -> Unit,
    onManageList: (String) -> Unit,
    onRenameGroup: (groupId: String, newName: String) -> Unit,
    onUngroup: (groupId: String) -> Unit,
    onOpenSyncSheet: () -> Unit,
    onToggleTaskComplete: (TodoTaskItem) -> Unit,
    onToggleTaskImportant: (TodoTaskItem) -> Unit,
    onClickTask: (String) -> Unit,
    sharedLists: List<SharedListSummary> = emptyList(),
    isLoadingSharedLists: Boolean = false,
    onOpenCreateSharedList: () -> Unit = {},
    onOpenJoinSharedList: () -> Unit = {},
    onOpenSharedHelp: () -> Unit = {},
) {
    var isSearchOpen by rememberSaveable { mutableStateOf(false) }
    var searchQuery by rememberSaveable { mutableStateOf("") }
    val trimmedQuery = searchQuery.trim()
    val isSearching = !isSidebarMode && trimmedQuery.isNotEmpty()

    BackHandler(enabled = !isSidebarMode && isSearchOpen) {
        isSearchOpen = false
        searchQuery = ""
    }

    val listTitlesById = remember(lists) {
        lists.associate { it.id to it.value.title }
    }
    val activeTasks = remember(tasks) { tasks.filter { !it.value.isCompleted } }
    val countsByListId = remember(activeTasks) {
        activeTasks.mapNotNull { it.value.listId }.groupingBy { it }.eachCount()
    }

    val todayCount = remember(activeTasks, today) {
        activeTasks.count { it.value.isTodayOrMyDay(today) }
    }
    val plannedCount = remember(activeTasks) {
        activeTasks.count { !it.value.dueDateKey.isNullOrBlank() }
    }
    val importantCount = remember(activeTasks) {
        activeTasks.count { it.value.isImportant }
    }
    val inboxCount = remember(activeTasks) {
        activeTasks.count { it.value.listId.isNullOrBlank() }
    }
    val allCount = activeTasks.size

    val isDark = isSystemInDarkTheme()
    val plannedAccent = if (isDark) Color(0xFF38BDF8) else Color(0xFF0284C7)

    val gridSmartViews = listOf(
        SmartViewItem(
            key = "today",
            label = "我的一天",
            iconRes = R.drawable.ic_today,
            count = todayCount,
            accentColor = MaterialTheme.colorScheme.primary,
            selected = activeFilter is TodoFilter.Today,
        ),
        SmartViewItem(
            key = "planned",
            label = "计划中",
            iconRes = R.drawable.ic_planned,
            count = plannedCount,
            accentColor = plannedAccent,
            selected = activeFilter is TodoFilter.Planned,
        ),
        SmartViewItem(
            key = "important",
            label = "重要",
            iconRes = R.drawable.ic_star,
            count = importantCount,
            accentColor = ImportantAmber,
            selected = activeFilter is TodoFilter.Important,
        ),
        SmartViewItem(
            key = "all",
            label = "全部待办",
            iconRes = R.drawable.ic_checklist,
            count = allCount,
            accentColor = MaterialTheme.colorScheme.secondary,
            selected = activeFilter is TodoFilter.All,
        ),
    )

    val inboxSmartView = SmartViewItem(
        key = "inbox",
        label = "收集箱",
        iconRes = R.drawable.ic_inbox,
        count = inboxCount,
        accentColor = MaterialTheme.colorScheme.primary,
        selected = activeFilter is TodoFilter.Inbox,
    )

    val searchResults = remember(tasks, listTitlesById, trimmedQuery, isSearching) {
        if (!isSearching) {
            emptyList()
        } else {
            tasks
                .filter { matchesSearch(it, listTitlesById[it.value.listId], trimmedQuery) }
                .sortedWith(
                    compareBy<TodoTaskItem> { it.value.isCompleted }
                        .thenByDescending { it.value.isImportant }
                        .thenByDescending { it.updatedAt },
                )
        }
    }

    val groupedBuckets = remember(lists) {
        lists
            .filter { !it.value.groupId.isNullOrBlank() && !it.value.groupName.isNullOrBlank() }
            .groupBy { it.value.groupId!! }
            .values
            .map { groupLists ->
                val first = groupLists.first().value
                ListGroupBucket(
                    group = TodoListGroupRef(first.groupId!!, first.groupName!!),
                    lists = groupLists.sortedBy { it.value.title.lowercase() },
                )
            }
            .sortedBy { it.group.name.lowercase() }
    }
    val ungroupedLists = remember(lists) {
        lists.filter { it.value.groupId.isNullOrBlank() || it.value.groupName.isNullOrBlank() }
    }

    val expandedGroups = remember { mutableStateMapOf<String, Boolean>() }
    var renamingGroup by remember { mutableStateOf<TodoListGroupRef?>(null) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .statusBarsPadding(),
    ) {
        OverviewTopHeader(
            authSnapshot = authSnapshot,
            syncState = syncState,
            activeUid = activeUid,
            pendingMutationCount = pendingMutationCount,
            isSidebarMode = isSidebarMode,
            isSearchOpen = isSearchOpen,
            isSearching = isSearching,
            onOpenSyncSheet = onOpenSyncSheet,
            onToggleSearch = {
                if (isSearchOpen) {
                    isSearchOpen = false
                    searchQuery = ""
                } else {
                    isSearchOpen = true
                }
            },
        )

        AnimatedVisibility(visible = !isSidebarMode && isSearchOpen) {
            OutlinedTextField(
                value = searchQuery,
                onValueChange = { searchQuery = it },
                placeholder = { Text("搜索待办标题、备注、标签、步骤或清单…") },
                singleLine = true,
                leadingIcon = {
                    Icon(
                        painter = painterResource(R.drawable.ic_search),
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                },
                trailingIcon = if (searchQuery.isNotEmpty()) {
                    {
                        IconButton(onClick = { searchQuery = "" }) {
                            Icon(
                                painter = painterResource(R.drawable.ic_close),
                                contentDescription = "清空搜索",
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    }
                } else {
                    null
                },
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp)
                    .padding(bottom = 8.dp),
            )
        }

        LazyColumn(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
            contentPadding = PaddingValues(
                horizontal = if (isSidebarMode) 12.dp else 16.dp,
                vertical = 8.dp,
            ),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (isSearching) {
                if (searchResults.isEmpty()) {
                    item(key = "search_empty") {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 24.dp, vertical = 48.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = "没有匹配的待办",
                                style = MaterialTheme.typography.titleMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Text(
                                text = "换个关键词试试，或清空搜索查看全部清单",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.75f),
                            )
                        }
                    }
                } else {
                    item(key = "search_header") {
                        Text(
                            text = "搜索结果 (${searchResults.size})",
                            style = MaterialTheme.typography.labelLarge,
                            color = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.padding(horizontal = 4.dp),
                        )
                    }
                    items(searchResults, key = { it.id }) { task ->
                        TaskRowCard(
                            task = task,
                            listTitle = listTitlesById[task.value.listId],
                            today = today,
                            deferredError = deferredTaskErrors[task.id],
                            onToggleComplete = { onToggleTaskComplete(task) },
                            onToggleImportant = { onToggleTaskImportant(task) },
                            onClick = { onClickTask(task.id) },
                        )
                    }
                }
            } else {
                if (isSidebarMode) {
                    item(key = "sidebar_smart_views") {
                        val sidebarItems = listOf(
                            gridSmartViews[0],
                            gridSmartViews[1],
                            gridSmartViews[2],
                            inboxSmartView,
                            gridSmartViews[3],
                        )
                        Surface(
                            shape = RoundedCornerShape(14.dp),
                            color = MaterialTheme.colorScheme.surface,
                            border = BorderStroke(
                                1.dp,
                                MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.7f),
                            ),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(modifier = Modifier.padding(6.dp)) {
                                sidebarItems.forEach { item ->
                                    SidebarSmartRow(
                                        item = item,
                                        onClick = { onSelectFilter(item.key) },
                                    )
                                }
                            }
                        }
                    }
                } else {
                    item(key = "smart_grid") {
                        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                SmartGridCard(
                                    item = gridSmartViews[0],
                                    onClick = { onSelectFilter(gridSmartViews[0].key) },
                                    modifier = Modifier.weight(1f),
                                )
                                SmartGridCard(
                                    item = gridSmartViews[1],
                                    onClick = { onSelectFilter(gridSmartViews[1].key) },
                                    modifier = Modifier.weight(1f),
                                )
                            }
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                SmartGridCard(
                                    item = gridSmartViews[2],
                                    onClick = { onSelectFilter(gridSmartViews[2].key) },
                                    modifier = Modifier.weight(1f),
                                )
                                SmartGridCard(
                                    item = gridSmartViews[3],
                                    onClick = { onSelectFilter(gridSmartViews[3].key) },
                                    modifier = Modifier.weight(1f),
                                )
                            }
                            InboxOverviewCard(
                                item = inboxSmartView,
                                onClick = { onSelectFilter(inboxSmartView.key) },
                            )
                        }
                    }
                }

                item(key = "lists_section_header") {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 4.dp, vertical = 2.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "我的清单",
                            style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        if (lists.isNotEmpty()) {
                            Text(
                                text = "${lists.size}",
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }

                if (lists.isEmpty()) {
                    item(key = "empty_custom_lists") {
                        Surface(
                            shape = RoundedCornerShape(14.dp),
                            color = MaterialTheme.colorScheme.surface,
                            border = BorderStroke(
                                1.dp,
                                MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.7f),
                            ),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(
                                text = "暂无自定义清单，点击下方新建清单分类整理待办",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(16.dp),
                            )
                        }
                    }
                } else {
                    items(groupedBuckets, key = { "group_${it.group.id}" }) { bucket ->
                        val isExpanded = expandedGroups[bucket.group.id] ?: true
                        GroupListsCard(
                            bucket = bucket,
                            isExpanded = isExpanded,
                            activeFilter = activeFilter,
                            countsByListId = countsByListId,
                            highlightSelected = isSidebarMode,
                            onToggleExpand = { expandedGroups[bucket.group.id] = !isExpanded },
                            onSelectList = { listId -> onSelectFilter("list:$listId") },
                            onManageList = onManageList,
                            onRenameGroup = { renamingGroup = bucket.group },
                            onUngroup = { onUngroup(bucket.group.id) },
                        )
                    }

                    if (ungroupedLists.isNotEmpty()) {
                        if (groupedBuckets.isNotEmpty()) {
                            item(key = "ungrouped_label") {
                                Text(
                                    text = "未分组",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(horizontal = 4.dp),
                                )
                            }
                        }
                        item(key = "ungrouped_card") {
                            Surface(
                                shape = RoundedCornerShape(14.dp),
                                color = MaterialTheme.colorScheme.surface,
                                border = BorderStroke(
                                    1.dp,
                                    MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.7f),
                                ),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column {
                                    ungroupedLists.forEachIndexed { index, list ->
                                        if (index > 0) {
                                            HorizontalDivider(
                                                color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f),
                                                modifier = Modifier.padding(start = 46.dp),
                                            )
                                        }
                                        OverviewCustomListRow(
                                            title = list.value.title,
                                            count = countsByListId[list.id] ?: 0,
                                            selected = isSidebarMode &&
                                                activeFilter is TodoFilter.CustomList &&
                                                activeFilter.listId == list.id,
                                            indented = false,
                                            onClick = { onSelectFilter("list:${list.id}") },
                                            onManage = { onManageList(list.id) },
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                item(key = "shared_lists_header") {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 4.dp, vertical = 2.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "共享项目清单",
                            style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            TextButton(onClick = onOpenSharedHelp) {
                                Text("使用说明", style = MaterialTheme.typography.labelMedium)
                            }
                            if (authSnapshot.status == AuthStatus.AUTHENTICATED) {
                                Text(
                                    text = if (isLoadingSharedLists) "同步中…" else "${sharedLists.size}",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    }
                }

                item(key = "shared_lists_card") {
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = MaterialTheme.colorScheme.surface,
                        border = BorderStroke(
                            1.dp,
                            MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.7f),
                        ),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column {
                            if (authSnapshot.status != AuthStatus.AUTHENTICATED) {
                                Text(
                                    text = "登录后可创建共享项目清单并发送邀请链接，让不会用 GitHub Issue 的伙伴也能一起协作待办。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(14.dp),
                                )
                                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 8.dp, vertical = 4.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    TextButton(onClick = onOpenSyncSheet) {
                                        Text("登录以开启")
                                    }
                                    TextButton(onClick = onOpenSharedHelp) {
                                        Text("查看指南")
                                    }
                                }
                            } else {
                                if (sharedLists.isEmpty()) {
                                    Text(
                                        text = if (isLoadingSharedLists) {
                                            "正在加载共享清单…"
                                        } else {
                                            "创建清单并发链接给朋友或同事，打开即可共同记录、指派与勾选完成。"
                                        },
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        modifier = Modifier.padding(14.dp),
                                    )
                                } else {
                                    sharedLists.forEachIndexed { idx, sList ->
                                        if (idx > 0) {
                                            HorizontalDivider(
                                                color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f),
                                                modifier = Modifier.padding(start = 46.dp),
                                            )
                                        }
                                        val selected = isSidebarMode &&
                                            activeFilter is TodoFilter.SharedList &&
                                            activeFilter.listId == sList.id
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .background(
                                                    if (selected) {
                                                        MaterialTheme.colorScheme.primary.copy(alpha = 0.1f)
                                                    } else {
                                                        Color.Transparent
                                                    },
                                                )
                                                .clickable { onSelectFilter("shared:${sList.id}") }
                                                .padding(horizontal = 14.dp, vertical = 12.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                                        ) {
                                            Icon(
                                                painter = painterResource(R.drawable.ic_cloud),
                                                contentDescription = null,
                                                tint = MaterialTheme.colorScheme.primary,
                                                modifier = Modifier.size(20.dp),
                                            )
                                            Column(modifier = Modifier.weight(1f)) {
                                                Text(
                                                    text = sList.title,
                                                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                                Text(
                                                    text = "${sList.memberCount} 人 · ${if (sList.role == SharedListRole.OWNER) "拥有者" else "协作者"}",
                                                    style = MaterialTheme.typography.labelSmall,
                                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                )
                                            }
                                            if (sList.activeTaskCount > 0) {
                                                Text(
                                                    text = "${sList.activeTaskCount}",
                                                    style = MaterialTheme.typography.labelMedium,
                                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                )
                                            }
                                        }
                                    }
                                }

                                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 8.dp, vertical = 4.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    TextButton(onClick = onOpenCreateSharedList) {
                                        Text("新建共享清单")
                                    }
                                    TextButton(onClick = onOpenJoinSharedList) {
                                        Text("通过链接加入")
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        OverviewBottomBar(
            isSearching = isSearching,
            onCreateList = onCreateList,
        )
    }

    val targetGroup = renamingGroup
    if (targetGroup != null) {
        var name by remember(targetGroup.id) { mutableStateOf(targetGroup.name) }
        val trimmed = name.trim()
        val tooLong = trimmed.codePointCount(0, trimmed.length) > TodoRepository.MAX_TITLE_LENGTH
        AlertDialog(
            onDismissRequest = { renamingGroup = null },
            title = { Text("重命名分组") },
            text = {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text("分组名称") },
                    isError = tooLong,
                    supportingText = if (tooLong) {
                        { Text("分组名称最多 ${TodoRepository.MAX_TITLE_LENGTH} 个字符") }
                    } else {
                        null
                    },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        onRenameGroup(targetGroup.id, trimmed)
                        renamingGroup = null
                    },
                    enabled = trimmed.isNotEmpty() && !tooLong,
                ) {
                    Text("保存")
                }
            },
            dismissButton = {
                TextButton(onClick = { renamingGroup = null }) {
                    Text("取消")
                }
            },
        )
    }
}

@Composable
private fun OverviewTopHeader(
    authSnapshot: AuthSnapshot,
    syncState: SyncUiState,
    activeUid: String,
    pendingMutationCount: Int,
    deferredTaskErrors: Map<String, String> = emptyMap(),
    isSidebarMode: Boolean,
    isSearchOpen: Boolean,
    isSearching: Boolean,
    onOpenSyncSheet: () -> Unit,
    onToggleSearch: () -> Unit,
) {
    val cloudTint = when (authSnapshot.status) {
        AuthStatus.REAUTH_REQUIRED -> MaterialTheme.colorScheme.error
        AuthStatus.AUTHENTICATED -> MaterialTheme.colorScheme.primary
        AuthStatus.GUEST -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    val hasStatusDot = syncState.isSyncing ||
        pendingMutationCount > 0 ||
        authSnapshot.status == AuthStatus.REAUTH_REQUIRED
    val titleText = if (authSnapshot.status == AuthStatus.GUEST) {
        "云待办"
    } else {
        authSnapshot.displayName?.takeIf { it.isNotBlank() } ?: activeUid
    }
    val statusText = when {
        authSnapshot.status == AuthStatus.REAUTH_REQUIRED -> "需要重新授权"
        authSnapshot.status == AuthStatus.GUEST -> "本地离线模式"
        syncState.isSyncing -> "正在同步…"
        pendingMutationCount > 0 -> "待同步 $pendingMutationCount 项"
        else -> "已同步"
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = if (isSidebarMode) 12.dp else 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Row(
            modifier = Modifier
                .weight(1f)
                .clip(RoundedCornerShape(12.dp))
                .clickable(onClick = onOpenSyncSheet)
                .padding(horizontal = 6.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier.size(38.dp),
                contentAlignment = Alignment.Center,
            ) {
                AccountAvatar(
                    authSnapshot = authSnapshot,
                    tint = cloudTint,
                    size = 38.dp,
                )
                if (hasStatusDot) {
                    Box(
                        modifier = Modifier
                            .align(Alignment.TopEnd)
                            .size(8.dp)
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

            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = titleText,
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = MaterialTheme.colorScheme.onBackground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = statusText,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (authSnapshot.status == AuthStatus.REAUTH_REQUIRED) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        if (!isSidebarMode) {
            IconButton(onClick = onToggleSearch) {
                Icon(
                    painter = painterResource(if (isSearchOpen) R.drawable.ic_close else R.drawable.ic_search),
                    contentDescription = if (isSearchOpen) "关闭搜索" else "全局搜索",
                    tint = if (isSearchOpen || isSearching) {
                        MaterialTheme.colorScheme.primary
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                    modifier = Modifier.size(20.dp),
                )
            }
        }
    }
}

@Composable
private fun SmartGridCard(
    item: SmartViewItem,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.7f)),
        modifier = modifier
            .clip(RoundedCornerShape(14.dp))
            .clickable(onClick = onClick),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    modifier = Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .background(item.accentColor.copy(alpha = 0.14f)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        painter = painterResource(item.iconRes),
                        contentDescription = null,
                        tint = item.accentColor,
                        modifier = Modifier.size(18.dp),
                    )
                }
                Text(
                    text = "${item.count}",
                    style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold),
                    color = MaterialTheme.colorScheme.onSurface,
                )
            }
            Text(
                text = item.label,
                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.Medium),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun InboxOverviewCard(
    item: SmartViewItem,
    onClick: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.7f)),
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .clickable(onClick = onClick),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .background(item.accentColor.copy(alpha = 0.14f)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        painter = painterResource(item.iconRes),
                        contentDescription = null,
                        tint = item.accentColor,
                        modifier = Modifier.size(18.dp),
                    )
                }
                Text(
                    text = item.label,
                    style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium),
                    color = MaterialTheme.colorScheme.onSurface,
                )
            }

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (item.count > 0) {
                    Text(
                        text = "${item.count}",
                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Icon(
                    painter = painterResource(R.drawable.ic_chevron_right),
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.7f),
                    modifier = Modifier.size(16.dp),
                )
            }
        }
    }
}

@Composable
private fun SidebarSmartRow(
    item: SmartViewItem,
    onClick: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = if (item.selected) MaterialTheme.colorScheme.secondaryContainer else Color.Transparent,
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onClick),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 10.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.weight(1f),
            ) {
                Icon(
                    painter = painterResource(item.iconRes),
                    contentDescription = null,
                    tint = item.accentColor,
                    modifier = Modifier.size(18.dp),
                )
                Text(
                    text = item.label,
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontWeight = if (item.selected) FontWeight.SemiBold else FontWeight.Normal,
                    ),
                    color = if (item.selected) {
                        MaterialTheme.colorScheme.onSecondaryContainer
                    } else {
                        MaterialTheme.colorScheme.onSurface
                    },
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (item.count > 0) {
                Text(
                    text = "${item.count}",
                    style = MaterialTheme.typography.labelMedium,
                    color = if (item.selected) {
                        MaterialTheme.colorScheme.onSecondaryContainer
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                )
            }
        }
    }
}

@Composable
private fun GroupListsCard(
    bucket: ListGroupBucket,
    isExpanded: Boolean,
    activeFilter: TodoFilter,
    countsByListId: Map<String, Int>,
    highlightSelected: Boolean,
    onToggleExpand: () -> Unit,
    onSelectList: (String) -> Unit,
    onManageList: (String) -> Unit,
    onRenameGroup: () -> Unit,
    onUngroup: () -> Unit,
) {
    var showGroupMenu by remember { mutableStateOf(false) }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.7f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(onClick = onToggleExpand)
                    .padding(start = 14.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    modifier = Modifier.weight(1f),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_folder),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = bucket.group.name,
                        style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = "${bucket.lists.size}",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(
                        painter = painterResource(
                            if (isExpanded) R.drawable.ic_chevron_down else R.drawable.ic_chevron_right,
                        ),
                        contentDescription = if (isExpanded) "收起分组" else "展开分组",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(18.dp),
                    )
                    Box {
                        IconButton(
                            onClick = { showGroupMenu = true },
                            modifier = Modifier.size(36.dp),
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.ic_more_vert),
                                contentDescription = "分组操作",
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                        DropdownMenu(
                            expanded = showGroupMenu,
                            onDismissRequest = { showGroupMenu = false },
                        ) {
                            DropdownMenuItem(
                                text = { Text("重命名分组") },
                                onClick = {
                                    showGroupMenu = false
                                    onRenameGroup()
                                },
                            )
                            DropdownMenuItem(
                                text = { Text("解散分组") },
                                onClick = {
                                    showGroupMenu = false
                                    onUngroup()
                                },
                            )
                        }
                    }
                }
            }

            if (isExpanded) {
                bucket.lists.forEach { list ->
                    HorizontalDivider(
                        color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f),
                        modifier = Modifier.padding(start = 46.dp),
                    )
                    OverviewCustomListRow(
                        title = list.value.title,
                        count = countsByListId[list.id] ?: 0,
                        selected = highlightSelected &&
                            activeFilter is TodoFilter.CustomList &&
                            activeFilter.listId == list.id,
                        indented = true,
                        onClick = { onSelectList(list.id) },
                        onManage = { onManageList(list.id) },
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun OverviewCustomListRow(
    title: String,
    count: Int,
    selected: Boolean,
    indented: Boolean,
    onClick: () -> Unit,
    onManage: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(
                if (selected) MaterialTheme.colorScheme.secondaryContainer else Color.Transparent,
            )
            .combinedClickable(
                onClick = onClick,
                onLongClick = onManage,
            )
            .padding(
                start = if (indented) 26.dp else 14.dp,
                end = 4.dp,
                top = 6.dp,
                bottom = 6.dp,
            ),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier.weight(1f),
        ) {
            Icon(
                painter = painterResource(R.drawable.ic_list),
                contentDescription = null,
                tint = if (selected) {
                    MaterialTheme.colorScheme.onSecondaryContainer
                } else {
                    MaterialTheme.colorScheme.primary
                },
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = title,
                style = MaterialTheme.typography.bodyMedium.copy(
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                ),
                color = if (selected) {
                    MaterialTheme.colorScheme.onSecondaryContainer
                } else {
                    MaterialTheme.colorScheme.onSurface
                },
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

        Row(verticalAlignment = Alignment.CenterVertically) {
            if (count > 0) {
                Text(
                    text = "$count",
                    style = MaterialTheme.typography.labelMedium,
                    color = if (selected) {
                        MaterialTheme.colorScheme.onSecondaryContainer
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                    modifier = Modifier.padding(end = 2.dp),
                )
            }
            IconButton(
                onClick = onManage,
                modifier = Modifier.size(36.dp),
            ) {
                Icon(
                    painter = painterResource(R.drawable.ic_more_vert),
                    contentDescription = "管理清单",
                    tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.75f),
                    modifier = Modifier.size(18.dp),
                )
            }
        }
    }
}

@Composable
private fun OverviewBottomBar(
    isSearching: Boolean,
    onCreateList: () -> Unit,
) {
    Surface(
        color = MaterialTheme.colorScheme.surface,
        tonalElevation = 1.dp,
        modifier = Modifier
            .fillMaxWidth()
            .navigationBarsPadding()
            .then(if (isSearching) Modifier.imePadding() else Modifier),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(onClick = onCreateList)
                    .padding(horizontal = 16.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(
                    painter = painterResource(R.drawable.ic_add),
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.size(20.dp),
                )
                Text(
                    text = "新建清单",
                    style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium),
                    color = MaterialTheme.colorScheme.primary,
                )
            }
        }
    }
}
