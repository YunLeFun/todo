package `fun`.yunle.todo.ui.shared

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.data.shared.SharedCopyProjection
import `fun`.yunle.todo.data.shared.SharedInvitePreview
import `fun`.yunle.todo.data.shared.SharedInviteTokenParser
import `fun`.yunle.todo.data.shared.SharedListRole
import `fun`.yunle.todo.data.shared.SharedListSnapshot
import `fun`.yunle.todo.data.shared.SharedListsRepository
import `fun`.yunle.todo.data.shared.SharedListsUiState
import `fun`.yunle.todo.data.shared.SharedProjectedTask
import kotlinx.coroutines.launch
import java.util.UUID

private class AndroidCreateRetryPlan(
    val uid: String,
    val sessionId: String?,
    val listId: String,
    var listCreated: Boolean,
    val title: String,
    val tasks: List<SharedProjectedTask>,
    var nextTaskIndex: Int,
)

@Composable
fun CreateSharedListDialog(
    sharedState: SharedListsUiState,
    repository: SharedListsRepository,
    personalLists: List<TodoListItem>,
    personalTasks: List<TodoTaskItem>,
    onDismiss: () -> Unit,
    onCreated: (listId: String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val initialUid = remember { sharedState.activeUid }
    val initialSessionId = remember { sharedState.activeSessionId }
    var title by remember { mutableStateOf("") }
    var selectedSourceListId by remember { mutableStateOf("") }
    var includeCompleted by remember { mutableStateOf(false) }
    var showSourceMenu by remember { mutableStateOf(false) }
    var isSubmitting by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var retryPlan by remember { mutableStateOf<AndroidCreateRetryPlan?>(null) }

    LaunchedEffect(sharedState.activeUid, sharedState.activeSessionId) {
        if (sharedState.activeUid != initialUid || sharedState.activeSessionId != initialSessionId) {
            onDismiss()
        }
    }

    val sourceTasks = remember(selectedSourceListId, includeCompleted, personalTasks) {
        if (selectedSourceListId.isEmpty()) {
            emptyList()
        } else {
            personalTasks.filter {
                it.value.listId == selectedSourceListId && (includeCompleted || !it.value.isCompleted)
            }
        }
    }
    val projection = remember(sourceTasks) {
        SharedCopyProjection.projectPersonalTasks(sourceTasks)
    }

    AlertDialog(
        onDismissRequest = { if (!isSubmitting) onDismiss() },
        title = { Text("新建共享清单") },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 420.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                OutlinedTextField(
                    value = title,
                    onValueChange = { title = it },
                    label = { Text("共享清单名称") },
                    singleLine = true,
                    enabled = !isSubmitting,
                    modifier = Modifier.fillMaxWidth(),
                )

                if (personalLists.isNotEmpty()) {
                    Box {
                        val selectedTitle = personalLists.firstOrNull { it.id == selectedSourceListId }?.value?.title
                            ?: "创建空白共享清单"
                        OutlinedButton(
                            onClick = { showSourceMenu = true },
                            enabled = !isSubmitting,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text("复制来源：$selectedTitle")
                        }
                        DropdownMenu(expanded = showSourceMenu, onDismissRequest = { showSourceMenu = false }) {
                            DropdownMenuItem(
                                text = { Text("创建空白共享清单") },
                                onClick = {
                                    selectedSourceListId = ""
                                    retryPlan = null
                                    showSourceMenu = false
                                },
                            )
                            personalLists.forEach { list ->
                                DropdownMenuItem(
                                    text = { Text(list.value.title) },
                                    onClick = {
                                        selectedSourceListId = list.id
                                        retryPlan = null
                                        if (title.isBlank()) {
                                            title = "${list.value.title}（共享）"
                                        }
                                        showSourceMenu = false
                                    },
                                )
                            }
                        }
                    }

                    if (selectedSourceListId.isNotEmpty()) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Checkbox(
                                checked = includeCompleted,
                                onCheckedChange = {
                                    includeCompleted = it
                                    retryPlan = null
                                },
                                enabled = !isSubmitting,
                            )
                            Text("包含已完成待办", style = MaterialTheme.typography.bodyMedium)
                        }
                        Surface(
                            color = MaterialTheme.colorScheme.surfaceVariant,
                            shape = MaterialTheme.shapes.small,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text("预计带入 ${projection.included.size} 项待办", style = MaterialTheme.typography.labelLarge)
                                projection.downgradeSummaryLines.forEach { line ->
                                    Text("• $line", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                            }
                        }
                    }
                }

                errorMessage?.let { msg ->
                    Text(msg, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                }
            }
        },
        confirmButton = {
            Button(
                enabled = !isSubmitting && title.trim().isNotEmpty(),
                onClick = {
                    val trimmed = title.trim()
                    val uid = sharedState.activeUid ?: return@Button
                    val sessionId = sharedState.activeSessionId
                    val plan = retryPlan?.takeIf {
                        it.uid == uid && it.sessionId == sessionId && it.title == trimmed
                    } ?: AndroidCreateRetryPlan(
                        uid = uid,
                        sessionId = sessionId,
                        listId = UUID.randomUUID().toString().lowercase(),
                        listCreated = false,
                        title = trimmed,
                        tasks = projection.included,
                        nextTaskIndex = 0,
                    ).also { retryPlan = it }

                    scope.launch {
                        isSubmitting = true
                        errorMessage = null
                        try {
                            if (!plan.listCreated) {
                                repository.createSharedListIdempotent(
                                    id = plan.listId,
                                    title = plan.title,
                                    expectedUid = plan.uid,
                                    expectedSessionId = plan.sessionId,
                                )
                                plan.listCreated = true
                            }
                            while (plan.nextTaskIndex < plan.tasks.size) {
                                val item = plan.tasks[plan.nextTaskIndex]
                                repository.mutateTask(
                                    listId = plan.listId,
                                    taskId = item.taskId,
                                    expectedVersion = 0,
                                    value = item.value,
                                    mutationId = item.mutationId,
                                    expectedUid = plan.uid,
                                    expectedSessionId = plan.sessionId,
                                )
                                plan.nextTaskIndex += 1
                            }
                            repository.refreshSnapshot(plan.listId, force = true)
                            onCreated(plan.listId)
                        } catch (e: Exception) {
                            errorMessage = e.message ?: "创建失败"
                        } finally {
                            isSubmitting = false
                        }
                    }
                },
            ) {
                Text(if (isSubmitting) "创建中…" else "创建")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !isSubmitting) { Text("取消") }
        },
    )
}

@Composable
fun ShareManageDialog(
    listId: String,
    snapshot: SharedListSnapshot,
    sharedState: SharedListsUiState,
    repository: SharedListsRepository,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val currentSnapshot = sharedState.snapshotsByListId[listId] ?: snapshot
    val isOwner = currentSnapshot.list.role == SharedListRole.OWNER
    val activeMembers = currentSnapshot.members.filter { it.active }
    val invites = sharedState.invitesByListId[listId].orEmpty()

    var renameText by remember(listId) { mutableStateOf(currentSnapshot.list.title) }
    var expiresInHours by remember { mutableIntStateOf(24 * 7) }
    var maxUses by remember { mutableIntStateOf(20) }
    var generatedShareUrl by remember { mutableStateOf<String?>(null) }
    var copiedNotice by remember { mutableStateOf(false) }
    var isBusy by remember { mutableStateOf(false) }
    var confirmDissolveOrLeave by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(listId, isOwner) {
        if (isOwner) {
            repository.loadInvites(listId)
        }
    }

    AlertDialog(
        onDismissRequest = { if (!isBusy) onDismiss() },
        title = { Text("成员与共享管理") },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 460.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (isOwner) {
                    OutlinedTextField(
                        value = renameText,
                        onValueChange = { renameText = it },
                        label = { Text("共享清单名称") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Button(
                        enabled = !isBusy && renameText.trim().isNotEmpty(),
                        onClick = {
                            scope.launch {
                                isBusy = true
                                errorMessage = null
                                try {
                                    repository.renameSharedList(listId, renameText.trim())
                                } catch (e: Exception) {
                                    errorMessage = e.message ?: "重命名失败"
                                } finally {
                                    isBusy = false
                                }
                            }
                        },
                    ) {
                        Text("保存名称")
                    }

                    HorizontalDivider()
                    Text("生成邀请链接", style = MaterialTheme.typography.titleSmall)
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf(24 to "24小时", 24 * 7 to "7天", 24 * 30 to "30天").forEach { (hrs, label) ->
                            FilterChip(
                                selected = expiresInHours == hrs,
                                onClick = { expiresInHours = hrs },
                                label = { Text(label) },
                            )
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf(1 to "1次", 5 to "5次", 20 to "20次", 50 to "50次").forEach { (uses, label) ->
                            FilterChip(
                                selected = maxUses == uses,
                                onClick = { maxUses = uses },
                                label = { Text(label) },
                            )
                        }
                    }

                    Button(
                        enabled = !isBusy,
                        onClick = {
                            scope.launch {
                                isBusy = true
                                errorMessage = null
                                try {
                                    val created = repository.createInvite(listId, expiresInHours, maxUses)
                                    generatedShareUrl = SharedInviteTokenParser.buildInviteShareUrl(created.token)
                                    copiedNotice = false
                                } catch (e: Exception) {
                                    errorMessage = e.message ?: "生成邀请失败"
                                } finally {
                                    isBusy = false
                                }
                            }
                        },
                    ) {
                        Text("生成新邀请链接")
                    }

                    generatedShareUrl?.let { url ->
                        Surface(
                            color = MaterialTheme.colorScheme.surfaceVariant,
                            shape = MaterialTheme.shapes.small,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text(url, style = MaterialTheme.typography.bodySmall)
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    OutlinedButton(onClick = {
                                        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                                        clipboard.setPrimaryClip(ClipData.newPlainText("共享清单邀请链接", url))
                                        copiedNotice = true
                                    }) {
                                        Text(if (copiedNotice) "已复制" else "复制链接")
                                    }
                                    Button(onClick = {
                                        val sendIntent = Intent(Intent.ACTION_SEND).apply {
                                            type = "text/plain"
                                            putExtra(Intent.EXTRA_TEXT, "邀请你加入共享清单「${currentSnapshot.list.title}」：$url")
                                        }
                                        context.startActivity(Intent.createChooser(sendIntent, "分享邀请链接"))
                                    }) {
                                        Text("分享")
                                    }
                                }
                            }
                        }
                    }

                    Text("有效邀请 (${invites.size})", style = MaterialTheme.typography.titleSmall)
                    if (listId in sharedState.loadingInviteIds && invites.isEmpty()) {
                        CircularProgressIndicator()
                    } else if (invites.isEmpty()) {
                        Text("暂无有效邀请链接", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    } else {
                        invites.forEach { invite ->
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text("已用 ${invite.useCount}/${invite.maxUses} 次", style = MaterialTheme.typography.bodyMedium)
                                    Text("过期：${invite.expiresAt}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                                TextButton(onClick = {
                                    scope.launch {
                                        isBusy = true
                                        try {
                                            repository.revokeInvite(listId, invite.id)
                                        } catch (e: Exception) {
                                            errorMessage = e.message
                                        } finally {
                                            isBusy = false
                                        }
                                    }
                                }) {
                                    Text("撤销", color = MaterialTheme.colorScheme.error)
                                }
                            }
                        }
                    }
                    HorizontalDivider()
                }

                Text("成员 (${activeMembers.size})", style = MaterialTheme.typography.titleSmall)
                activeMembers.forEach { member ->
                    val label = member.displayName?.takeIf { it.isNotBlank() } ?: member.uid.take(8)
                    val displayLabel = if (member.uid == sharedState.activeUid) "$label（我）" else label
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(displayLabel, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                            Text(if (member.role == SharedListRole.OWNER) "拥有者" else "协作者", style = MaterialTheme.typography.labelSmall)
                        }
                        if (isOwner && member.role != SharedListRole.OWNER && member.uid != sharedState.activeUid) {
                            TextButton(onClick = {
                                scope.launch {
                                    isBusy = true
                                    try {
                                        repository.removeMember(listId, member.uid)
                                    } catch (e: Exception) {
                                        errorMessage = e.message
                                    } finally {
                                        isBusy = false
                                    }
                                }
                            }) {
                                Text("移除", color = MaterialTheme.colorScheme.error)
                            }
                        }
                    }
                }

                errorMessage?.let { msg ->
                    Text(msg, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                }

                OutlinedButton(
                    onClick = { confirmDissolveOrLeave = true },
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !isBusy,
                ) {
                    Text(if (isOwner) "解散共享清单" else "退出共享清单")
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("完成") }
        },
    )

    if (confirmDissolveOrLeave) {
        AlertDialog(
            onDismissRequest = { confirmDissolveOrLeave = false },
            title = { Text(if (isOwner) "确认解散清单？" else "确认退出清单？") },
            text = {
                Text(
                    if (isOwner) {
                        "解散后所有成员将无法访问「${currentSnapshot.list.title}」，所有共享待办将被删除。"
                    } else {
                        "退出后你将无法继续查看或编辑「${currentSnapshot.list.title}」。"
                    },
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    confirmDissolveOrLeave = false
                    scope.launch {
                        isBusy = true
                        try {
                            if (isOwner) {
                                repository.dissolveSharedList(listId)
                            } else {
                                repository.removeMember(listId, "me")
                            }
                            onDismiss()
                        } catch (e: Exception) {
                            errorMessage = e.message
                        } finally {
                            isBusy = false
                        }
                    }
                }) {
                    Text(if (isOwner) "确认解散" else "确认退出", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmDissolveOrLeave = false }) { Text("取消") }
            },
        )
    }
}

@Composable
fun JoinSharedListDialog(
    repository: SharedListsRepository,
    initialInput: String = "",
    onDismiss: () -> Unit,
    onJoined: (listId: String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var rawInput by remember(initialInput) { mutableStateOf(initialInput) }
    var preview by remember { mutableStateOf<SharedInvitePreview?>(null) }
    var previewForToken by remember { mutableStateOf<String?>(null) }
    var previewForUid by remember { mutableStateOf<String?>(null) }
    var previewForSessionId by remember { mutableStateOf<String?>(null) }
    var previewRequestSeq by remember { mutableIntStateOf(0) }
    var isLoadingPreview by remember { mutableStateOf(false) }
    var isJoining by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }

    val extractedToken = SharedInviteTokenParser.extractToken(rawInput)
    val repoState = repository.state.value
    val previewMatchesCurrent = preview != null &&
        extractedToken != null &&
        previewForToken == extractedToken &&
        previewForUid == repoState.activeUid &&
        previewForSessionId == repoState.activeSessionId

    fun invalidatePreview() {
        previewRequestSeq += 1
        preview = null
        previewForToken = null
        previewForUid = null
        previewForSessionId = null
        isLoadingPreview = false
    }

    LaunchedEffect(repoState.activeUid, repoState.activeSessionId) {
        invalidatePreview()
    }

    fun loadPreview() {
        val token = extractedToken
        if (token == null) {
            errorMessage = "未识别到有效的邀请 Token（请包含 #token=...）"
            return
        }
        val startUid = repoState.activeUid
        val startSessionId = repoState.activeSessionId
        previewRequestSeq += 1
        val reqSeq = previewRequestSeq
        scope.launch {
            isLoadingPreview = true
            errorMessage = null
            try {
                val fetched = repository.previewInvite(
                    token = token,
                    expectedUid = startUid,
                    expectedSessionId = startSessionId,
                )
                val nowState = repository.state.value
                if (previewRequestSeq == reqSeq &&
                    SharedInviteTokenParser.extractToken(rawInput) == token &&
                    nowState.activeUid == startUid &&
                    nowState.activeSessionId == startSessionId
                ) {
                    preview = fetched
                    previewForToken = token
                    previewForUid = startUid
                    previewForSessionId = startSessionId
                }
            } catch (e: Exception) {
                val nowState = repository.state.value
                if (previewRequestSeq == reqSeq &&
                    nowState.activeUid == startUid &&
                    nowState.activeSessionId == startSessionId
                ) {
                    errorMessage = e.message ?: "核验邀请失败"
                }
            } finally {
                if (previewRequestSeq == reqSeq) {
                    isLoadingPreview = false
                }
            }
        }
    }

    LaunchedEffect(initialInput) {
        if (initialInput.isNotBlank() && SharedInviteTokenParser.extractToken(initialInput) != null) {
            loadPreview()
        }
    }

    AlertDialog(
        onDismissRequest = { if (!isJoining) onDismiss() },
        title = { Text("加入共享清单") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = rawInput,
                    onValueChange = {
                        rawInput = it
                        invalidatePreview()
                        errorMessage = null
                    },
                    label = { Text("粘贴邀请链接 (/join#token=...) 或口令") },
                    modifier = Modifier.fillMaxWidth(),
                )

                OutlinedButton(
                    onClick = { loadPreview() },
                    enabled = extractedToken != null && !isLoadingPreview && !isJoining,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(if (isLoadingPreview) "核验中…" else "核验邀请详情")
                }

                if (previewMatchesCurrent) {
                    preview?.let { info ->
                        Surface(
                            color = MaterialTheme.colorScheme.surfaceVariant,
                            shape = MaterialTheme.shapes.small,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text("共享清单：${info.listTitle}", fontWeight = FontWeight.SemiBold)
                                info.ownerDisplayName?.let { Text("创建者：$it", style = MaterialTheme.typography.bodySmall) }
                                Text("成员：${info.memberCount}/${info.maxMembers}", style = MaterialTheme.typography.bodySmall)
                                Text("有效期至：${info.expiresAt}", style = MaterialTheme.typography.labelSmall)
                            }
                        }
                    }
                }

                errorMessage?.let { msg ->
                    Text(msg, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                }
            }
        },
        confirmButton = {
            val token = extractedToken
            val info = preview
            if (previewMatchesCurrent && info != null && token != null) {
                val boundUid = previewForUid
                val boundSessionId = previewForSessionId
                Button(
                    enabled = !isJoining,
                    onClick = {
                        scope.launch {
                            isJoining = true
                            errorMessage = null
                            try {
                                val res = repository.joinInvite(
                                    token = token,
                                    expectedUid = boundUid,
                                    expectedSessionId = boundSessionId,
                                )
                                onJoined(res.list.id)
                            } catch (e: Exception) {
                                errorMessage = e.message ?: "加入失败"
                            } finally {
                                isJoining = false
                            }
                        }
                    },
                ) {
                    Text(if (isJoining) "加入中…" else if (info.alreadyMember) "进入清单" else "确认加入")
                }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !isJoining) { Text("关闭") }
        },
    )
}

@Composable
fun SharedHelpDialog(
    isAuthenticated: Boolean,
    onDismiss: () -> Unit,
    onOpenSignIn: () -> Unit,
    onOpenCreate: () -> Unit,
    onOpenJoin: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("共享项目清单使用指南") },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 460.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    text = "不用学 GitHub Issue，发一个链接就能和朋友、同事或客户共同记录和推进项目待办。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )

                Surface(
                    color = MaterialTheme.colorScheme.surfaceVariant,
                    shape = MaterialTheme.shapes.small,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text("三步开始协作", fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.labelLarge)
                        Text("1. 创建或复制清单：在总览页「共享项目清单」新建空白清单，或从个人清单带降级预览复制基础待办。", style = MaterialTheme.typography.bodySmall)
                        Text("2. 生成并分享邀请链接：进入清单点击右上角管理按钮，生成 /join#token=... 链接并复制或通过系统分享发出。", style = MaterialTheme.typography.bodySmall)
                        Text("3. 伙伴加入一起推进：协作者点击「通过链接加入」粘贴链接或口令，核验后即可互相指派与勾选完成。", style = MaterialTheme.typography.bodySmall)
                    }
                }

                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("权限分工", fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.labelLarge)
                    Text(
                        text = "拥有者与协作者均可增改待办、指派成员与完成任务；删除待办仅限清单拥有者或该待办创建者；仅拥有者可重命名、管理/撤销邀请、移除成员或解散清单。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("隐私与数据隔离", fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.labelLarge)
                    Text(
                        text = "共享待办仅包含标题、状态、重要度、纯文本备注、截止日期、子步骤与 HTTP(S) 链接；不读取个人「我的一天」、重复规则、本地闹钟提醒、小组件、COS 附件或 JSON 备份。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        },
        confirmButton = {
            if (isAuthenticated) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = {
                        onDismiss()
                        onOpenJoin()
                    }) {
                        Text("链接加入")
                    }
                    Button(onClick = {
                        onDismiss()
                        onOpenCreate()
                    }) {
                        Text("新建共享")
                    }
                }
            } else {
                Button(onClick = {
                    onDismiss()
                    onOpenSignIn()
                }) {
                    Text("去登录开启")
                }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("关闭") }
        },
    )
}
