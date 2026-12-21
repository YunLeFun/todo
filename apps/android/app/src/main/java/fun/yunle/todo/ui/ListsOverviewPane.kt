package `fun`.yunle.todo.ui

import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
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
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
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
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import `fun`.yunle.todo.R
import `fun`.yunle.todo.auth.AuthSnapshot
import `fun`.yunle.todo.auth.AuthStatus
import `fun`.yunle.todo.data.SyncUiState
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.model.ListGroupBucket
import `fun`.yunle.todo.data.model.ListGroupPreferences
import `fun`.yunle.todo.data.model.MyDayDisplayMode
import `fun`.yunle.todo.data.model.TodoListGroupRef
import `fun`.yunle.todo.data.shared.SharedListRole
import `fun`.yunle.todo.data.shared.SharedListSummary
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.ui.theme.ImportantAmber
import java.time.LocalDate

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
    myDayDisplayMode: MyDayDisplayMode = MyDayDisplayMode.INCLUDE_OVERDUE,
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
    groupPreferences: ListGroupPreferences = ListGroupPreferences(),
    onToggleGroupCollapsed: (groupId: String) -> Unit = {},
    onMoveGroup: (groupId: String, delta: Int) -> Unit = { _, _ -> },
    onReorderGroups: (orderedIds: List<String>) -> Unit = {},
    onOpenSyncSheet: () -> Unit,
    onToggleTaskComplete: (TodoTaskItem) -> Unit,
    onToggleTaskImportant: (TodoTaskItem) -> Unit,
    onClickTask: (String) -> Unit,
    onLongClickTask: ((TodoTaskItem) -> Unit)? = null,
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

    val todayCount = remember(activeTasks, today, myDayDisplayMode) {
        activeTasks.count { it.value.matchesMyDayMode(myDayDisplayMode, today) }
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

    val groupedBuckets = remember(lists, groupPreferences) {
        ListGroupPreferences.buildBuckets(lists, groupPreferences)
    }
    val ungroupedLists = remember(lists) {
        lists.filter { it.value.groupId.isNullOrBlank() || it.value.groupName.isNullOrBlank() }
    }

    var renamingGroup by remember { mutableStateOf<TodoListGroupRef?>(null) }
    var showReorderGroupsDialog by remember { mutableStateOf(false) }
    var isSharedSectionCollapsed by rememberSaveable { mutableStateOf(false) }

    val listState = rememberLazyListState()
    val haptic = LocalHapticFeedback.current
    var draggingGroupId by remember { mutableStateOf<String?>(null) }
    var dragOffsetY by remember { mutableFloatStateOf(0f) }
    var liveGroupOrder by remember { mutableStateOf<List<String>?>(null) }

    val displayedBuckets = remember(groupedBuckets, liveGroupOrder) {
        val activeOrder = liveGroupOrder ?: return@remember groupedBuckets
        val byId = groupedBuckets.associateBy { it.group.id }
        val seen = HashSet<String>()
        buildList {
            for (gid in activeOrder) {
                val matched = byId[gid] ?: continue
                if (seen.add(gid)) add(matched)
            }
            for (bucket in groupedBuckets) {
                if (seen.add(bucket.group.id)) add(bucket)
            }
        }
    }
    val latestBuckets by rememberUpdatedState(displayedBuckets)
    val latestPersistedOrder by rememberUpdatedState(groupedBuckets.map { it.group.id })
    val latestOnReorderGroups by rememberUpdatedState(onReorderGroups)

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
            state = listState,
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
                            onLongClick = onLongClickTask?.let { handler -> { handler(task) } },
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

                val hasSharedLists = authSnapshot.status == AuthStatus.AUTHENTICATED && sharedLists.isNotEmpty()
                if (hasSharedLists) {
                    sharedListsSection(
                        authSnapshot = authSnapshot,
                        sharedLists = sharedLists,
                        isLoadingSharedLists = isLoadingSharedLists,
                        isCollapsed = isSharedSectionCollapsed,
                        isSidebarMode = isSidebarMode,
                        activeFilter = activeFilter,
                        onToggleCollapsed = { isSharedSectionCollapsed = !isSharedSectionCollapsed },
                        onSelectFilter = onSelectFilter,
                        onOpenSyncSheet = onOpenSyncSheet,
                        onOpenCreateSharedList = onOpenCreateSharedList,
                        onOpenJoinSharedList = onOpenJoinSharedList,
                        onOpenSharedHelp = onOpenSharedHelp,
                    )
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
                    itemsIndexed(displayedBuckets, key = { _, bucket -> "group_${bucket.group.id}" }) { index, bucket ->
                        val isExpanded = !bucket.isCollapsed
                        val isDragging = draggingGroupId == bucket.group.id
                        val openTaskCount = if (bucket.isCollapsed) {
                            val listIds = bucket.lists.mapTo(HashSet()) { it.id }
                            tasks.count { task ->
                                !task.value.isCompleted && task.value.listId != null && listIds.contains(task.value.listId)
                            }
                        } else {
                            0
                        }
                        GroupListsCard(
                            bucket = bucket,
                            isExpanded = isExpanded,
                            openTaskCount = openTaskCount,
                            canMoveUp = index > 0,
                            canMoveDown = index < displayedBuckets.lastIndex,
                            canReorder = displayedBuckets.size > 1,
                            isDragging = isDragging,
                            dragOffsetY = if (isDragging) dragOffsetY else 0f,
                            activeFilter = activeFilter,
                            countsByListId = countsByListId,
                            highlightSelected = isSidebarMode,
                            headerDragModifier = Modifier.pointerInput(bucket.group.id) {
                                detectDragGesturesAfterLongPress(
                                    onDragStart = {
                                        if (latestBuckets.size <= 1) return@detectDragGesturesAfterLongPress
                                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                        draggingGroupId = bucket.group.id
                                        dragOffsetY = 0f
                                        liveGroupOrder = latestBuckets.map { it.group.id }
                                    },
                                    onDrag = { change, dragAmount ->
                                        if (draggingGroupId != bucket.group.id) return@detectDragGesturesAfterLongPress
                                        change.consume()
                                        dragOffsetY += dragAmount.y
                                        val currentOrder = liveGroupOrder ?: return@detectDragGesturesAfterLongPress
                                        val currentIdx = currentOrder.indexOf(bucket.group.id)
                                        if (currentIdx == -1) return@detectDragGesturesAfterLongPress

                                        val visibleGroups = listState.layoutInfo.visibleItemsInfo
                                            .filter { (it.key as? String)?.startsWith("group_") == true }
                                        val draggedInfo = visibleGroups.firstOrNull { it.key == "group_${bucket.group.id}" }
                                            ?: return@detectDragGesturesAfterLongPress
                                        val draggedCenter = draggedInfo.offset + dragOffsetY + draggedInfo.size / 2f

                                        val targetIdx = when {
                                            dragOffsetY > 0f && currentIdx < currentOrder.lastIndex -> {
                                                val nextKey = "group_${currentOrder[currentIdx + 1]}"
                                                val nextInfo = visibleGroups.firstOrNull { it.key == nextKey }
                                                if (nextInfo != null && draggedCenter > nextInfo.offset + nextInfo.size / 2f) {
                                                    currentIdx + 1
                                                } else {
                                                    null
                                                }
                                            }
                                            dragOffsetY < 0f && currentIdx > 0 -> {
                                                val prevKey = "group_${currentOrder[currentIdx - 1]}"
                                                val prevInfo = visibleGroups.firstOrNull { it.key == prevKey }
                                                if (prevInfo != null && draggedCenter < prevInfo.offset + prevInfo.size / 2f) {
                                                    currentIdx - 1
                                                } else {
                                                    null
                                                }
                                            }
                                            else -> null
                                        }

                                        if (targetIdx != null) {
                                            val targetInfo = visibleGroups.firstOrNull {
                                                it.key == "group_${currentOrder[targetIdx]}"
                                            }
                                            val mutable = currentOrder.toMutableList()
                                            val moved = mutable.removeAt(currentIdx)
                                            mutable.add(targetIdx, moved)
                                            liveGroupOrder = mutable
                                            if (targetInfo != null) {
                                                dragOffsetY -= (targetInfo.offset - draggedInfo.offset).toFloat()
                                            }
                                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        }
                                    },
                                    onDragEnd = {
                                        val finalOrder = liveGroupOrder
                                        draggingGroupId = null
                                        dragOffsetY = 0f
                                        liveGroupOrder = null
                                        if (finalOrder != null && finalOrder != latestPersistedOrder) {
                                            latestOnReorderGroups(finalOrder)
                                        }
                                    },
                                    onDragCancel = {
                                        draggingGroupId = null
                                        dragOffsetY = 0f
                                        liveGroupOrder = null
                                    },
                                )
                            },
                            onToggleExpand = { onToggleGroupCollapsed(bucket.group.id) },
                            onSelectList = { listId -> onSelectFilter("list:$listId") },
                            onManageList = onManageList,
                            onMoveUp = { onMoveGroup(bucket.group.id, -1) },
                            onMoveDown = { onMoveGroup(bucket.group.id, 1) },
                            onOpenReorder = { showReorderGroupsDialog = true },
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

                if (!hasSharedLists) {
                    sharedListsSection(
                        authSnapshot = authSnapshot,
                        sharedLists = sharedLists,
                        isLoadingSharedLists = isLoadingSharedLists,
                        isCollapsed = isSharedSectionCollapsed,
                        isSidebarMode = isSidebarMode,
                        activeFilter = activeFilter,
                        onToggleCollapsed = { isSharedSectionCollapsed = !isSharedSectionCollapsed },
                        onSelectFilter = onSelectFilter,
                        onOpenSyncSheet = onOpenSyncSheet,
                        onOpenCreateSharedList = onOpenCreateSharedList,
                        onOpenJoinSharedList = onOpenJoinSharedList,
                        onOpenSharedHelp = onOpenSharedHelp,
                    )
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

    if (showReorderGroupsDialog && groupedBuckets.size > 1) {
        ReorderListGroupsDialog(
            groups = groupedBuckets.map { it.group },
            onDismiss = { showReorderGroupsDialog = false },
            onSave = { orderedIds ->
                onReorderGroups(orderedIds)
                showReorderGroupsDialog = false
            },
        )
    }
}

@Composable
private fun ReorderListGroupsDialog(
    groups: List<TodoListGroupRef>,
    onDismiss: () -> Unit,
    onSave: (List<String>) -> Unit,
) {
    var draft by remember(groups) { mutableStateOf(groups) }
    val latestDraft by rememberUpdatedState(draft)
    val rowHeights = remember { mutableStateMapOf<String, Int>() }
    var draggingId by remember { mutableStateOf<String?>(null) }
    var dragOffsetY by remember { mutableFloatStateOf(0f) }
    val haptic = LocalHapticFeedback.current

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("调整分组顺序") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text = "按住左侧拖拽手柄可上下排序，或点击右侧按钮调整",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(bottom = 4.dp),
                )
                draft.forEachIndexed { index, group ->
                    val isDragging = draggingId == group.id
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .zIndex(if (isDragging) 1f else 0f)
                            .onGloballyPositioned { coords ->
                                rowHeights[group.id] = coords.size.height
                            }
                            .graphicsLayer {
                                translationY = if (isDragging) dragOffsetY else 0f
                                shadowElevation = if (isDragging) 8f else 0f
                                scaleX = if (isDragging) 1.02f else 1f
                                scaleY = if (isDragging) 1.02f else 1f
                            }
                            .background(
                                color = if (isDragging) {
                                    MaterialTheme.colorScheme.surfaceContainerHigh
                                } else {
                                    Color.Transparent
                                },
                                shape = RoundedCornerShape(8.dp),
                            )
                            .padding(vertical = 4.dp, horizontal = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            modifier = Modifier.weight(1f),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(28.dp)
                                    .pointerInput(group.id) {
                                        detectDragGestures(
                                            onDragStart = {
                                                draggingId = group.id
                                                dragOffsetY = 0f
                                                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                            },
                                            onDrag = { change, dragAmount ->
                                                if (draggingId != group.id) return@detectDragGestures
                                                change.consume()
                                                dragOffsetY += dragAmount.y
                                                val currentList = latestDraft
                                                val currentIdx = currentList.indexOfFirst { it.id == group.id }
                                                if (currentIdx == -1) return@detectDragGestures

                                                if (dragOffsetY > 0f && currentIdx < currentList.lastIndex) {
                                                    val nextItem = currentList[currentIdx + 1]
                                                    val threshold = (rowHeights[nextItem.id] ?: 96) / 2f
                                                    if (dragOffsetY > threshold) {
                                                        val mutable = currentList.toMutableList()
                                                        val moved = mutable.removeAt(currentIdx)
                                                        mutable.add(currentIdx + 1, moved)
                                                        draft = mutable
                                                        dragOffsetY -= (rowHeights[nextItem.id] ?: 96).toFloat()
                                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                    }
                                                } else if (dragOffsetY < 0f && currentIdx > 0) {
                                                    val prevItem = currentList[currentIdx - 1]
                                                    val threshold = (rowHeights[prevItem.id] ?: 96) / 2f
                                                    if (dragOffsetY < -threshold) {
                                                        val mutable = currentList.toMutableList()
                                                        val moved = mutable.removeAt(currentIdx)
                                                        mutable.add(currentIdx - 1, moved)
                                                        draft = mutable
                                                        dragOffsetY += (rowHeights[prevItem.id] ?: 96).toFloat()
                                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                    }
                                                }
                                            },
                                            onDragEnd = {
                                                draggingId = null
                                                dragOffsetY = 0f
                                            },
                                            onDragCancel = {
                                                draggingId = null
                                                dragOffsetY = 0f
                                            },
                                        )
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    painter = painterResource(R.drawable.ic_tune),
                                    contentDescription = "拖拽调整顺序",
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                            Icon(
                                painter = painterResource(R.drawable.ic_folder),
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.size(18.dp),
                            )
                            Text(
                                text = group.name,
                                style = MaterialTheme.typography.bodyMedium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            TextButton(
                                onClick = {
                                    if (index > 0) {
                                        val next = draft.toMutableList()
                                        val moved = next.removeAt(index)
                                        next.add(index - 1, moved)
                                        draft = next
                                    }
                                },
                                enabled = index > 0,
                            ) {
                                Text("上移")
                            }
                            TextButton(
                                onClick = {
                                    if (index < draft.lastIndex) {
                                        val next = draft.toMutableList()
                                        val moved = next.removeAt(index)
                                        next.add(index + 1, moved)
                                        draft = next
                                    }
                                },
                                enabled = index < draft.lastIndex,
                            ) {
                                Text("下移")
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = { onSave(draft.map { it.id }) }) {
                Text("保存")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("取消")
            }
        },
    )
}

private fun LazyListScope.sharedListsSection(
    authSnapshot: AuthSnapshot,
    sharedLists: List<SharedListSummary>,
    isLoadingSharedLists: Boolean,
    isCollapsed: Boolean,
    isSidebarMode: Boolean,
    activeFilter: TodoFilter,
    onToggleCollapsed: () -> Unit,
    onSelectFilter: (String) -> Unit,
    onOpenSyncSheet: () -> Unit,
    onOpenCreateSharedList: () -> Unit,
    onOpenJoinSharedList: () -> Unit,
    onOpenSharedHelp: () -> Unit,
) {
    val isAuthenticated = authSnapshot.status == AuthStatus.AUTHENTICATED
    val hasSharedLists = isAuthenticated && sharedLists.isNotEmpty()

    item(key = "shared_lists_header") {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 4.dp, vertical = 2.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                modifier = if (hasSharedLists) {
                    Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(onClick = onToggleCollapsed)
                        .padding(vertical = 4.dp, horizontal = 2.dp)
                } else {
                    Modifier.padding(vertical = 4.dp, horizontal = 2.dp)
                },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (hasSharedLists) {
                    Icon(
                        painter = painterResource(
                            if (isCollapsed) R.drawable.ic_chevron_right else R.drawable.ic_chevron_down,
                        ),
                        contentDescription = if (isCollapsed) "展开共享清单" else "收起共享清单",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(16.dp),
                    )
                }
                Text(
                    text = "共享项目清单",
                    style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (isAuthenticated) {
                    Text(
                        text = if (isLoadingSharedLists) "同步中…" else "${sharedLists.size}",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                if (isAuthenticated) {
                    IconButton(
                        onClick = onOpenCreateSharedList,
                        modifier = Modifier.size(32.dp),
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.ic_add),
                            contentDescription = "新建共享清单",
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    IconButton(
                        onClick = onOpenJoinSharedList,
                        modifier = Modifier.size(32.dp),
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.ic_link),
                            contentDescription = "通过链接加入",
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }
                IconButton(
                    onClick = onOpenSharedHelp,
                    modifier = Modifier.size(32.dp),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_info),
                        contentDescription = "共享使用说明",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        }
    }

    if (hasSharedLists && isCollapsed) {
        return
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
                if (!isAuthenticated) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 14.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "开启共享项目清单",
                                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                                color = MaterialTheme.colorScheme.onSurface,
                            )
                            Text(
                                text = "登录后可创建或通过邀请链接协作待办",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        TextButton(onClick = onOpenSyncSheet) {
                            Text("登录以开启")
                        }
                    }
                } else if (sharedLists.isEmpty()) {
                    Text(
                        text = if (isLoadingSharedLists) {
                            "正在加载共享清单…"
                        } else {
                            "暂无共享清单，创建并发链接即可一起记录与完成。"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                    )
                    if (!isLoadingSharedLists) {
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 8.dp, vertical = 2.dp),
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
                                .padding(horizontal = 14.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.ic_cloud),
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.size(18.dp),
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
            }
        }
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

            if (item.count > 0) {
                Text(
                    text = "${item.count}",
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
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
    openTaskCount: Int,
    canMoveUp: Boolean,
    canMoveDown: Boolean,
    canReorder: Boolean,
    isDragging: Boolean,
    dragOffsetY: Float,
    activeFilter: TodoFilter,
    countsByListId: Map<String, Int>,
    highlightSelected: Boolean,
    headerDragModifier: Modifier = Modifier,
    onToggleExpand: () -> Unit,
    onSelectList: (String) -> Unit,
    onManageList: (String) -> Unit,
    onMoveUp: () -> Unit,
    onMoveDown: () -> Unit,
    onOpenReorder: () -> Unit,
    onRenameGroup: () -> Unit,
    onUngroup: () -> Unit,
) {
    var showGroupMenu by remember { mutableStateOf(false) }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(
            width = if (isDragging) 1.5.dp else 1.dp,
            color = if (isDragging) {
                MaterialTheme.colorScheme.primary.copy(alpha = 0.7f)
            } else {
                MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.7f)
            },
        ),
        modifier = Modifier
            .fillMaxWidth()
            .zIndex(if (isDragging) 1f else 0f)
            .graphicsLayer {
                translationY = dragOffsetY
                shadowElevation = if (isDragging) 12f else 0f
                scaleX = if (isDragging) 1.02f else 1f
                scaleY = if (isDragging) 1.02f else 1f
            },
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .then(headerDragModifier)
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
                        text = if (!isExpanded && openTaskCount > 0) "${bucket.lists.size} · $openTaskCount 项待办" else "${bucket.lists.size}",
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
                            if (canMoveUp) {
                                DropdownMenuItem(
                                    text = { Text("上移分组") },
                                    onClick = {
                                        showGroupMenu = false
                                        onMoveUp()
                                    },
                                )
                            }
                            if (canMoveDown) {
                                DropdownMenuItem(
                                    text = { Text("下移分组") },
                                    onClick = {
                                        showGroupMenu = false
                                        onMoveDown()
                                    },
                                )
                            }
                            if (canReorder) {
                                DropdownMenuItem(
                                    text = { Text("调整分组顺序") },
                                    onClick = {
                                        showGroupMenu = false
                                        onOpenReorder()
                                    },
                                )
                                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
                            }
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
