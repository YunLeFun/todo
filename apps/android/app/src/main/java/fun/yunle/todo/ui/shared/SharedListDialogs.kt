package `fun`.yunle.todo.ui.shared

import `fun`.yunle.todo.ui.tagAccent
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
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
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.R
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.TodoTagHelper
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.data.shared.SharedCopyProjection
import `fun`.yunle.todo.data.shared.SharedInvitePreview
import `fun`.yunle.todo.data.shared.SharedInviteTokenParser
import `fun`.yunle.todo.data.shared.SharedListMember
import `fun`.yunle.todo.data.shared.SharedListRole
import `fun`.yunle.todo.data.shared.SharedListSnapshot
import `fun`.yunle.todo.data.shared.SharedListsRepository
import `fun`.yunle.todo.data.shared.SharedListsUiState
import `fun`.yunle.todo.data.shared.SharedPresentationFormatter
import `fun`.yunle.todo.data.shared.SharedProjectedTask
import `fun`.yunle.todo.ui.rememberAvatarBitmap
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.UUID

private class AndroidCreateRetryPlan(
    val uid: String,
    val sessionId: String?,
    val origin: String,
    val listId: String,
    var listCreated: Boolean,
    val title: String,
    val tasks: List<SharedProjectedTask>,
    var nextTaskIndex: Int,
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CreateSharedListDialog(
    sharedState: SharedListsUiState,
    repository: SharedListsRepository,
    personalLists: List<TodoListItem>,
    personalTasks: List<TodoTaskItem>,
    initialSourceListId: String? = null,
    origin: String = "new",
    expectedUid: String? = sharedState.activeUid,
    expectedSessionId: String? = sharedState.activeSessionId,
    onDismiss: () -> Unit,
    onCreated: (listId: String, fromQuickCopy: Boolean, isPartial: Boolean) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val initialUid = remember { expectedUid ?: sharedState.activeUid }
    val initialSessionId = remember { expectedSessionId ?: sharedState.activeSessionId }
    val initialFoundList = remember(initialSourceListId) {
        initialSourceListId?.let { id -> personalLists.firstOrNull { it.id == id } }
    }
    val initialPrefilledTitle = remember(initialFoundList?.id) {
        initialFoundList?.let { SharedCopyProjection.buildSharedCopyTitle(it.value.title) }.orEmpty()
    }
    var title by remember { mutableStateOf(initialPrefilledTitle) }
    var lastAutoPrefilledTitle by remember { mutableStateOf(initialPrefilledTitle) }
    var selectedSourceListId by remember { mutableStateOf(initialFoundList?.id.orEmpty()) }
    var missingSourceWarning by remember {
        mutableStateOf(initialSourceListId != null && initialFoundList == null)
    }
    var includeCompleted by remember { mutableStateOf(false) }
    var showSourceMenu by remember { mutableStateOf(false) }
    var isSubmitting by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var pendingCreateId by remember { mutableStateOf(UUID.randomUUID().toString().lowercase()) }
    var retryPlan by remember { mutableStateOf<AndroidCreateRetryPlan?>(null) }
    var dialogActive by remember { mutableStateOf(true) }

    DisposableEffect(Unit) {
        onDispose { dialogActive = false }
    }

    val inputsLocked = isSubmitting || retryPlan?.listCreated == true

    LaunchedEffect(sharedState.activeUid, sharedState.activeSessionId) {
        if (sharedState.activeUid != initialUid || sharedState.activeSessionId != initialSessionId) {
            onDismiss()
        }
    }

    LaunchedEffect(personalLists) {
        if (!inputsLocked && selectedSourceListId.isNotEmpty() && personalLists.none { it.id == selectedSourceListId }) {
            selectedSourceListId = ""
            missingSourceWarning = true
            if (title == lastAutoPrefilledTitle) {
                title = ""
                lastAutoPrefilledTitle = ""
            }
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

    val createSheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    ModalBottomSheet(
        onDismissRequest = { if (!inputsLocked) onDismiss() },
        sheetState = createSheetState,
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
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(38.dp)
                            .clip(CircleShape)
                            .background(MaterialTheme.colorScheme.primary.copy(alpha = 0.12f)),
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.ic_add),
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    Column {
                        Text(
                            text = if (selectedSourceListId.isEmpty()) "新建共享清单" else "复制为共享清单",
                            style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                        )
                        Text(
                            text = "独立协作空间，原个人清单保持不变",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                TextButton(onClick = onDismiss, enabled = !isSubmitting) {
                    Text("取消")
                }
            }

            OutlinedTextField(
                value = title,
                onValueChange = {
                    title = it
                    if (!inputsLocked && retryPlan?.listCreated != true) {
                        retryPlan = null
                        pendingCreateId = UUID.randomUUID().toString().lowercase()
                    }
                },
                label = { Text("共享清单名称") },
                placeholder = { Text("例如：旅行筹备、装修采购、项目冲刺") },
                singleLine = true,
                enabled = !inputsLocked,
                modifier = Modifier.fillMaxWidth(),
            )

            if (personalLists.isNotEmpty() || missingSourceWarning) {
                Surface(
                    color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f),
                    shape = RoundedCornerShape(16.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = "从个人清单复制（可选）",
                            style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        if (missingSourceWarning) {
                            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(
                                    text = "来源清单已不存在，请重新选择或改为创建空白共享清单。",
                                    color = MaterialTheme.colorScheme.tertiary,
                                    style = MaterialTheme.typography.bodySmall,
                                )
                                TextButton(
                                    enabled = !inputsLocked,
                                    onClick = {
                                        selectedSourceListId = ""
                                        missingSourceWarning = false
                                        retryPlan = null
                                        pendingCreateId = UUID.randomUUID().toString().lowercase()
                                    },
                                ) {
                                    Text("改为创建空白共享清单")
                                }
                            }
                        }
                        if (personalLists.isNotEmpty()) {
                            Box {
                                val selectedTitle = personalLists.firstOrNull { it.id == selectedSourceListId }?.value?.title
                                    ?: "创建空白共享清单"
                                OutlinedButton(
                                    onClick = { showSourceMenu = true },
                                    enabled = !inputsLocked,
                                    shape = RoundedCornerShape(12.dp),
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Text("复制来源：$selectedTitle")
                                }
                                DropdownMenu(expanded = showSourceMenu, onDismissRequest = { showSourceMenu = false }) {
                                    DropdownMenuItem(
                                        text = { Text("创建空白共享清单") },
                                        onClick = {
                                            selectedSourceListId = ""
                                            missingSourceWarning = false
                                            retryPlan = null
                                            pendingCreateId = UUID.randomUUID().toString().lowercase()
                                            if (title == lastAutoPrefilledTitle) {
                                                title = ""
                                                lastAutoPrefilledTitle = ""
                                            }
                                            showSourceMenu = false
                                        },
                                    )
                                    personalLists.forEach { list ->
                                        DropdownMenuItem(
                                            text = { Text(list.value.title) },
                                            onClick = {
                                                selectedSourceListId = list.id
                                                missingSourceWarning = false
                                                retryPlan = null
                                                pendingCreateId = UUID.randomUUID().toString().lowercase()
                                                if (title.isBlank() || title == lastAutoPrefilledTitle) {
                                                    val prefilled = SharedCopyProjection.buildSharedCopyTitle(list.value.title)
                                                    title = prefilled
                                                    lastAutoPrefilledTitle = prefilled
                                                }
                                                showSourceMenu = false
                                            },
                                        )
                                    }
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
                                        pendingCreateId = UUID.randomUUID().toString().lowercase()
                                    },
                                    enabled = !inputsLocked,
                                )
                                Text("包含已完成待办", style = MaterialTheme.typography.bodyMedium)
                            }
                            Surface(
                                color = MaterialTheme.colorScheme.surface,
                                shape = RoundedCornerShape(12.dp),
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
                }
            }

            val activeRetry = retryPlan
            if (activeRetry != null && activeRetry.listCreated && activeRetry.nextTaskIndex < activeRetry.tasks.size) {
                Surface(
                    color = MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.6f),
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = "已复制 ${activeRetry.nextTaskIndex}/${activeRetry.tasks.size} 项，剩余 ${activeRetry.tasks.size - activeRetry.nextTaskIndex} 项待重试",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSecondaryContainer,
                        )
                        OutlinedButton(
                            enabled = !isSubmitting,
                            onClick = {
                                scope.launch {
                                    val liveBefore = repository.state.value
                                    if (!dialogActive || liveBefore.activeUid != activeRetry.uid || liveBefore.activeSessionId != activeRetry.sessionId) {
                                        errorMessage = "当前登录账号已变更，无法打开原账号清单"
                                        return@launch
                                    }
                                    isSubmitting = true
                                    try {
                                        repository.refreshSnapshot(activeRetry.listId, force = true)
                                        val liveAfter = repository.state.value
                                        if (dialogActive && liveAfter.activeUid == activeRetry.uid && liveAfter.activeSessionId == activeRetry.sessionId) {
                                            onCreated(activeRetry.listId, false, true)
                                        }
                                    } catch (e: Exception) {
                                        errorMessage = e.message ?: "刷新清单失败"
                                    } finally {
                                        isSubmitting = false
                                    }
                                }
                            },
                        ) {
                            Text("打开已创建的清单")
                        }
                    }
                }
            }

            errorMessage?.let { msg ->
                Text(msg, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
            }

            Button(
                enabled = !isSubmitting &&
                    (!missingSourceWarning || retryPlan?.listCreated == true) &&
                    (title.trim().isNotEmpty() || retryPlan?.listCreated == true),
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
                onClick = {
                    val liveInitial = repository.state.value
                    val uid = liveInitial.activeUid ?: return@Button
                    val sessionId = liveInitial.activeSessionId
                    if (uid != initialUid || sessionId != initialSessionId) {
                        errorMessage = "当前登录账号已变更，请重新发起操作"
                        return@Button
                    }

                    val existing = retryPlan
                    val plan = if (existing != null && existing.listCreated) {
                        if (existing.uid != uid || existing.sessionId != sessionId) {
                            errorMessage = "当前登录账号已变更，已中止重试"
                            return@Button
                        }
                        existing
                    } else {
                        val trimmed = title.replace("\u0000", "").trim()
                        if (trimmed.isEmpty()) return@Button
                        if (trimmed.codePointCount(0, trimmed.length) > SharedCopyProjection.MAX_LIST_TITLE_CODE_POINTS) {
                            errorMessage = "共享清单名称不能超过 ${SharedCopyProjection.MAX_LIST_TITLE_CODE_POINTS} 个字符"
                            return@Button
                        }
                        if (selectedSourceListId.isNotEmpty() && personalLists.none { it.id == selectedSourceListId }) {
                            missingSourceWarning = true
                            errorMessage = "来源清单已不存在，请重新选择或改为创建空白共享清单"
                            return@Button
                        }
                        AndroidCreateRetryPlan(
                            uid = uid,
                            sessionId = sessionId,
                            origin = if (origin == "quick_copy" && selectedSourceListId.isNotEmpty()) "quick_copy" else "new",
                            listId = pendingCreateId,
                            listCreated = false,
                            title = trimmed,
                            tasks = projection.included,
                            nextTaskIndex = 0,
                        ).also { retryPlan = it }
                    }

                    scope.launch {
                        isSubmitting = true
                        errorMessage = null
                        try {
                            if (!plan.listCreated) {
                                val liveBeforeCreate = repository.state.value
                                if (!dialogActive || liveBeforeCreate.activeUid != plan.uid || liveBeforeCreate.activeSessionId != plan.sessionId) {
                                    errorMessage = "当前登录账号已变更，已中止创建"
                                    return@launch
                                }
                                repository.createSharedListIdempotent(
                                    id = plan.listId,
                                    title = plan.title,
                                    expectedUid = plan.uid,
                                    expectedSessionId = plan.sessionId,
                                )
                                plan.listCreated = true
                            }
                            while (plan.nextTaskIndex < plan.tasks.size) {
                                val liveBeforeTask = repository.state.value
                                if (!dialogActive || liveBeforeTask.activeUid != plan.uid || liveBeforeTask.activeSessionId != plan.sessionId) {
                                    errorMessage = "当前登录账号已变更，已中止复制以免写入其他账号"
                                    return@launch
                                }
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
                            val liveAfter = repository.state.value
                            if (!dialogActive || liveAfter.activeUid != plan.uid || liveAfter.activeSessionId != plan.sessionId) {
                                errorMessage = "当前登录账号已变更，已取消跳转"
                                return@launch
                            }
                            onCreated(plan.listId, plan.origin == "quick_copy", false)
                        } catch (e: Exception) {
                            errorMessage = if (plan.listCreated && plan.nextTaskIndex < plan.tasks.size) {
                                "共享清单已创建（已复制 ${plan.nextTaskIndex}/${plan.tasks.size} 项），失败原因：${e.message ?: "请重试"}"
                            } else {
                                e.message ?: "创建失败"
                            }
                        } finally {
                            isSubmitting = false
                        }
                    }
                },
            ) {
                Text(
                    when {
                        isSubmitting -> "创建中…"
                        retryPlan?.listCreated == true -> "重试未完成复制"
                        selectedSourceListId.isNotEmpty() -> "复制并创建"
                        else -> "创建共享清单"
                    },
                )
            }
        }
    }
}

private val AndroidMemberPalette = listOf(
    Color(0xFF2563EB),
    Color(0xFF16A34A),
    Color(0xFFF59E0B),
    Color(0xFF0284C7),
    Color(0xFF7C3AED),
    Color(0xFFE11D48),
)

@Composable
internal fun AndroidMemberAvatar(
    displayName: String?,
    uid: String,
    size: Dp,
    avatarUrl: String? = null,
    borderColor: Color? = null,
    modifier: Modifier = Modifier,
) {
    val idx = SharedPresentationFormatter.avatarToneIndex(uid, displayName)
    val toneColor = AndroidMemberPalette[idx]
    val initial = SharedPresentationFormatter.avatarInitial(displayName, uid)
    val loadedBitmap = rememberAvatarBitmap(avatarUrl)

    Box(
        contentAlignment = Alignment.Center,
        modifier = modifier
            .size(size)
            .clip(CircleShape)
            .background(toneColor.copy(alpha = 0.16f))
            .then(
                if (borderColor != null) {
                    Modifier.border(2.dp, borderColor, CircleShape)
                } else {
                    Modifier.border(
                        1.dp,
                        if (loadedBitmap != null) MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.45f) else toneColor.copy(alpha = 0.28f),
                        CircleShape,
                    )
                },
            ),
    ) {
        if (loadedBitmap != null) {
            Image(
                bitmap = loadedBitmap,
                contentDescription = displayName ?: "成员头像",
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            Text(
                text = initial,
                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                color = toneColor,
            )
        }
    }
}

private fun resolveAndroidMemberDisplayName(member: SharedListMember): String {
    val clean = member.displayName?.trim()
    return if (!clean.isNullOrEmpty()) clean else member.uid.take(8)
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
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
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val currentSnapshot = sharedState.snapshotsByListId[listId] ?: snapshot
    val isOwner = currentSnapshot.list.role == SharedListRole.OWNER
    val canManage = isOwner || currentSnapshot.list.isAdmin
    val activeMembers = currentSnapshot.members.filter { it.active }
    val invites = sharedState.invitesByListId[listId].orEmpty()

    var renameText by remember(listId) { mutableStateOf(currentSnapshot.list.title) }
    var isEditingTitle by remember(listId) { mutableStateOf(false) }
    var expiresInHours by remember { mutableIntStateOf(24 * 7) }
    var maxUses by remember { mutableIntStateOf(20) }
    var showRuleOptions by remember { mutableStateOf(false) }
    var generatedShareUrl by remember { mutableStateOf<String?>(null) }
    var lastCreatedRuleLabel by remember { mutableStateOf("7 天有效 · 限 20 人") }
    var copiedNotice by remember { mutableStateOf(false) }
    var isBusy by remember { mutableStateOf(false) }
    var isCreatingInvite by remember { mutableStateOf(false) }
    var confirmDissolveOrLeave by remember { mutableStateOf(false) }
    var memberPendingRemoval by remember { mutableStateOf<SharedListMember?>(null) }
    var errorMessage by remember { mutableStateOf<String?>(null) }

    val expiryShortLabel = when (expiresInHours) {
        24 -> "24 小时"
        24 * 30 -> "30 天"
        else -> "7 天"
    }
    val currentRuleLabel = "${expiryShortLabel}有效 · 限 $maxUses 人"

    fun createNewInvite() {
        if (isBusy || isCreatingInvite) return
        scope.launch {
            isCreatingInvite = true
            errorMessage = null
            val capturedRule = currentRuleLabel
            try {
                val created = repository.createInvite(listId, expiresInHours, maxUses)
                generatedShareUrl = SharedInviteTokenParser.buildInviteShareUrl(created.token)
                lastCreatedRuleLabel = capturedRule
                copiedNotice = false
            } catch (e: Exception) {
                errorMessage = e.message ?: "生成邀请失败"
            } finally {
                isCreatingInvite = false
            }
        }
    }

    fun copyUrl(url: String) {
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        clipboard.setPrimaryClip(ClipData.newPlainText("共享清单邀请链接", url))
        copiedNotice = true
    }

    LaunchedEffect(copiedNotice) {
        if (copiedNotice) {
            delay(2500)
            copiedNotice = false
        }
    }

    LaunchedEffect(listId, canManage) {
        if (canManage) {
            repository.loadInvites(listId)
        }
    }

    ModalBottomSheet(
        onDismissRequest = { if (!isBusy && !isCreatingInvite) onDismiss() },
        sheetState = sheetState,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "成员与共享",
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                )
                TextButton(
                    onClick = onDismiss,
                    enabled = !isBusy && !isCreatingInvite,
                ) {
                    Text("完成", fontWeight = FontWeight.SemiBold)
                }
            }

            // Hero Header: overlapping avatar cluster + list title + role pill
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 4.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                val visibleMembers = activeMembers.take(4)
                val extraCount = (activeMembers.size - visibleMembers.size).coerceAtLeast(0)
                val bgRingColor = MaterialTheme.colorScheme.surface

                Row(
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    visibleMembers.forEachIndexed { idx, member ->
                        AndroidMemberAvatar(
                            displayName = resolveAndroidMemberDisplayName(member),
                            uid = member.uid,
                            size = 46.dp,
                            avatarUrl = member.avatarUrl,
                            borderColor = bgRingColor,
                            modifier = if (idx > 0) Modifier.offset(x = (-10 * idx).dp) else Modifier,
                        )
                    }
                    if (extraCount > 0) {
                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .offset(x = (-10 * visibleMembers.size).dp)
                                .size(46.dp)
                                .clip(CircleShape)
                                .background(MaterialTheme.colorScheme.surfaceVariant)
                                .border(2.dp, bgRingColor, CircleShape),
                        ) {
                            Text(
                                text = "+$extraCount",
                                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    } else if (isOwner && activeMembers.size == 1) {
                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .offset(x = (-10).dp)
                                .size(46.dp)
                                .clip(CircleShape)
                                .background(MaterialTheme.colorScheme.surfaceVariant)
                                .border(2.dp, bgRingColor, CircleShape)
                                .border(1.dp, MaterialTheme.colorScheme.primary.copy(alpha = 0.45f), CircleShape)
                                .clickable(enabled = !isBusy && !isCreatingInvite) { createNewInvite() },
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.ic_add),
                                contentDescription = "生成邀请链接",
                                tint = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    }
                }

                if (isOwner && isEditingTitle) {
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OutlinedTextField(
                            value = renameText,
                            onValueChange = { renameText = it },
                            label = { Text("共享清单名称") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.End,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            TextButton(
                                onClick = {
                                    renameText = currentSnapshot.list.title
                                    isEditingTitle = false
                                },
                                enabled = !isBusy,
                            ) {
                                Text("取消")
                            }
                            Spacer(modifier = Modifier.width(6.dp))
                            Button(
                                enabled = !isBusy && renameText.trim().isNotEmpty(),
                                onClick = {
                                    scope.launch {
                                        isBusy = true
                                        errorMessage = null
                                        try {
                                            repository.renameSharedList(listId, renameText.trim())
                                            isEditingTitle = false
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
                        }
                    }
                } else {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.Center,
                    ) {
                        Text(
                            text = currentSnapshot.list.title,
                            style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold),
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (isOwner) {
                            IconButton(
                                onClick = {
                                    renameText = currentSnapshot.list.title
                                    isEditingTitle = true
                                },
                                modifier = Modifier.size(32.dp),
                            ) {
                                Icon(
                                    painter = painterResource(R.drawable.ic_edit),
                                    contentDescription = "重命名共享清单",
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                        }
                    }
                }

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Surface(
                        color = MaterialTheme.colorScheme.primary.copy(alpha = 0.12f),
                        shape = CircleShape,
                    ) {
                        Text(
                            text = if (isOwner) "拥有者" else if (canManage) "管理员" else "协作者",
                            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                            color = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                        )
                    }
                    Text(
                        text = "${activeMembers.size} 位成员",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                if (isOwner && activeMembers.size == 1) {
                    Text(
                        text = "生成链接发给伙伴，即可一起记录与推进待办",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }

            if (canManage) {
                Surface(
                    color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f),
                    shape = RoundedCornerShape(16.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = "邀请协作者",
                            style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )

                        Button(
                            enabled = !isBusy && !isCreatingInvite,
                            onClick = { createNewInvite() },
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(12.dp),
                        ) {
                            if (isCreatingInvite) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(16.dp),
                                    strokeWidth = 2.dp,
                                    color = MaterialTheme.colorScheme.onPrimary,
                                )
                            } else {
                                Icon(
                                    painter = painterResource(R.drawable.ic_link),
                                    contentDescription = null,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(if (isCreatingInvite) "正在生成邀请链接…" else "生成新邀请链接")
                        }

                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .clickable { showRuleOptions = !showRuleOptions }
                                .padding(horizontal = 4.dp, vertical = 4.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = "链接规则：$currentRuleLabel",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Text(
                                text = if (showRuleOptions) "收起" else "调整",
                                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                color = MaterialTheme.colorScheme.primary,
                            )
                        }

                        AnimatedVisibility(visible = showRuleOptions) {
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text(
                                    text = "有效期",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                                FlowRow(
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    verticalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    listOf(24 to "24 小时", 24 * 7 to "7 天", 24 * 30 to "30 天").forEach { (hrs, label) ->
                                        FilterChip(
                                            selected = expiresInHours == hrs,
                                            onClick = { expiresInHours = hrs },
                                            label = { Text(label) },
                                        )
                                    }
                                }
                                Text(
                                    text = "可用人数",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                                FlowRow(
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    verticalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    listOf(1 to "1 次", 5 to "5 次", 20 to "20 次", 50 to "50 次").forEach { (uses, label) ->
                                        FilterChip(
                                            selected = maxUses == uses,
                                            onClick = { maxUses = uses },
                                            label = { Text(label) },
                                        )
                                    }
                                }
                            }
                        }

                        generatedShareUrl?.let { url ->
                            Surface(
                                color = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.45f),
                                shape = RoundedCornerShape(14.dp),
                                border = BorderStroke(1.dp, MaterialTheme.colorScheme.primary.copy(alpha = 0.22f)),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(
                                    modifier = Modifier.padding(12.dp),
                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(
                                            text = "邀请链接已就绪",
                                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                            color = MaterialTheme.colorScheme.onSurface,
                                        )
                                        Surface(
                                            color = MaterialTheme.colorScheme.primary.copy(alpha = 0.14f),
                                            shape = CircleShape,
                                        ) {
                                            Text(
                                                text = lastCreatedRuleLabel,
                                                style = MaterialTheme.typography.labelSmall,
                                                color = MaterialTheme.colorScheme.primary,
                                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                                            )
                                        }
                                    }

                                    Surface(
                                        color = MaterialTheme.colorScheme.surface,
                                        shape = RoundedCornerShape(10.dp),
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable { copyUrl(url) },
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            Icon(
                                                painter = painterResource(R.drawable.ic_link),
                                                contentDescription = null,
                                                tint = MaterialTheme.colorScheme.primary,
                                                modifier = Modifier.size(14.dp),
                                            )
                                            Text(
                                                text = SharedPresentationFormatter.compactInviteUrl(url),
                                                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                maxLines = 1,
                                                overflow = TextOverflow.MiddleEllipsis,
                                            )
                                        }
                                    }

                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        FilledTonalButton(
                                            onClick = { copyUrl(url) },
                                            modifier = Modifier.weight(1f),
                                        ) {
                                            Icon(
                                                painter = painterResource(if (copiedNotice) R.drawable.ic_check else R.drawable.ic_copy),
                                                contentDescription = null,
                                                modifier = Modifier.size(16.dp),
                                            )
                                            Spacer(modifier = Modifier.width(6.dp))
                                            Text(if (copiedNotice) "已复制" else "复制链接")
                                        }
                                        Button(
                                            onClick = {
                                                val sendIntent = Intent(Intent.ACTION_SEND).apply {
                                                    type = "text/plain"
                                                    putExtra(Intent.EXTRA_TEXT, "邀请你加入共享清单「${currentSnapshot.list.title}」：$url")
                                                }
                                                context.startActivity(Intent.createChooser(sendIntent, "分享邀请链接"))
                                            },
                                            modifier = Modifier.weight(1f),
                                        ) {
                                            Icon(
                                                painter = painterResource(R.drawable.ic_share),
                                                contentDescription = null,
                                                modifier = Modifier.size(16.dp),
                                            )
                                            Spacer(modifier = Modifier.width(6.dp))
                                            Text("分享")
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                if (listId in sharedState.loadingInviteIds || invites.isNotEmpty()) {
                    Surface(
                        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f),
                        shape = RoundedCornerShape(16.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier.padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text(
                                text = "有效邀请链接 (${invites.size})",
                                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            if (listId in sharedState.loadingInviteIds && invites.isEmpty()) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                                    Text("正在同步有效邀请…", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                            } else {
                                invites.forEachIndexed { idx, invite ->
                                    if (idx > 0) {
                                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
                                    }
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        Column(
                                            modifier = Modifier.weight(1f),
                                            verticalArrangement = Arrangement.spacedBy(4.dp),
                                        ) {
                                            Text("已用 ${invite.useCount}/${invite.maxUses} 次", style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium))
                                            LinearProgressIndicator(
                                                progress = {
                                                    val maxVal = invite.maxUses.coerceAtLeast(1)
                                                    (invite.useCount.toFloat() / maxVal.toFloat()).coerceIn(0f, 1f)
                                                },
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .height(4.dp)
                                                    .clip(CircleShape),
                                            )
                                            Text(
                                                text = SharedPresentationFormatter.formatExpiryDetail(invite.expiresAt),
                                                style = MaterialTheme.typography.labelSmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                        }
                                        TextButton(
                                            enabled = !isBusy,
                                            onClick = {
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
                                            },
                                        ) {
                                            Text("撤销", color = MaterialTheme.colorScheme.error)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            Surface(
                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f),
                shape = RoundedCornerShape(16.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = "协作权限 · 允许协作者删除任意待办",
                            style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                        )
                        Text(
                            text = if (currentSnapshot.list.allowCollaboratorDelete) {
                                "已开启：所有协作者均可删除任意待办（含他人创建与已完成项）"
                            } else {
                                "默认关闭：协作者仅可删除自己创建的待办，拥有者可随时调整"
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    if (isOwner) {
                        Switch(
                            checked = currentSnapshot.list.allowCollaboratorDelete,
                            enabled = !isBusy,
                            onCheckedChange = { nextValue ->
                                scope.launch {
                                    isBusy = true
                                    errorMessage = null
                                    try {
                                        repository.updateSharedList(
                                            listId = listId,
                                            allowCollaboratorDelete = nextValue,
                                        )
                                    } catch (e: Exception) {
                                        errorMessage = e.message ?: "更新协作权限失败"
                                    } finally {
                                        isBusy = false
                                    }
                                }
                            },
                        )
                    } else {
                        Surface(
                            color = if (currentSnapshot.list.allowCollaboratorDelete) {
                                MaterialTheme.colorScheme.primary.copy(alpha = 0.12f)
                            } else {
                                MaterialTheme.colorScheme.surfaceVariant
                            },
                            shape = CircleShape,
                        ) {
                            Text(
                                text = if (currentSnapshot.list.allowCollaboratorDelete) "已开启" else "未开启",
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                color = if (currentSnapshot.list.allowCollaboratorDelete) {
                                    MaterialTheme.colorScheme.primary
                                } else {
                                    MaterialTheme.colorScheme.onSurfaceVariant
                                },
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                            )
                        }
                    }
                }
            }

            Surface(
                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f),
                shape = RoundedCornerShape(16.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        text = "成员 (${activeMembers.size})",
                        style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    activeMembers.forEachIndexed { idx, member ->
                        if (idx > 0) {
                            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
                        }
                        val label = resolveAndroidMemberDisplayName(member)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            AndroidMemberAvatar(
                                displayName = label,
                                uid = member.uid,
                                size = 36.dp,
                                avatarUrl = member.avatarUrl,
                            )
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        text = label,
                                        style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    if (member.uid == sharedState.activeUid) {
                                        Surface(
                                            color = MaterialTheme.colorScheme.primary.copy(alpha = 0.12f),
                                            shape = CircleShape,
                                        ) {
                                            Text(
                                                text = "我",
                                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                                color = MaterialTheme.colorScheme.primary,
                                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp),
                                            )
                                        }
                                    }
                                }
                                Text(
                                    text = when {
                                        member.role == SharedListRole.OWNER -> "拥有者 · 可管理成员与删除任意待办"
                                        member.isAdmin -> "管理员 · 可管理普通成员与删除任意待办"
                                        currentSnapshot.list.allowCollaboratorDelete -> "协作者 · 可增改完成与删除任意待办"
                                        else -> "协作者 · 可增改完成与删除自己创建"
                                    },
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            if (isOwner && member.role != SharedListRole.OWNER) {
                                TextButton(
                                    modifier = Modifier.testTag("shared.admin.${member.uid}"),
                                    enabled = !isBusy,
                                    onClick = {
                                        scope.launch {
                                            isBusy = true
                                            try {
                                                repository.setAdmin(listId, member.uid, !member.isAdmin, currentSnapshot.list.listRevision)
                                            } catch (e: Exception) {
                                                errorMessage = e.message
                                            } finally {
                                                isBusy = false
                                            }
                                        }
                                    },
                                ) { Text(if (member.isAdmin) "撤销管理员" else "设为管理员") }
                            }
                            if ((isOwner || (canManage && !member.isAdmin)) && member.role != SharedListRole.OWNER && member.uid != sharedState.activeUid) {
                                TextButton(
                                    enabled = !isBusy,
                                    onClick = { memberPendingRemoval = member },
                                ) {
                                    Text("移除", color = MaterialTheme.colorScheme.error)
                                }
                            }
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
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.error.copy(alpha = 0.35f)),
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
                enabled = !isBusy && !isCreatingInvite,
            ) {
                Text(if (isOwner) "解散共享清单" else "退出共享清单")
            }
        }
    }

    memberPendingRemoval?.let { target ->
        val targetLabel = resolveAndroidMemberDisplayName(target)
        AlertDialog(
            onDismissRequest = { memberPendingRemoval = null },
            title = { Text("移除成员「$targetLabel」？") },
            text = { Text("移除后对方将立即失去「${currentSnapshot.list.title}」的访问权限。") },
            confirmButton = {
                TextButton(onClick = {
                    val uid = target.uid
                    memberPendingRemoval = null
                    scope.launch {
                        isBusy = true
                        try {
                            repository.removeMember(listId, uid)
                        } catch (e: Exception) {
                            errorMessage = e.message
                        } finally {
                            isBusy = false
                        }
                    }
                }) {
                    Text("确认移除", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { memberPendingRemoval = null }) { Text("取消") }
            },
        )
    }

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

@OptIn(ExperimentalMaterial3Api::class)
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

    val context = LocalContext.current
    val joinSheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    ModalBottomSheet(
        onDismissRequest = { if (!isJoining) onDismiss() },
        sheetState = joinSheetState,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(38.dp)
                            .clip(CircleShape)
                            .background(MaterialTheme.colorScheme.primary.copy(alpha = 0.12f)),
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.ic_link),
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    Column {
                        Text(
                            text = "加入共享清单",
                            style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                        )
                        Text(
                            text = "粘贴邀请链接或口令，核验后即可协作",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                TextButton(onClick = onDismiss, enabled = !isJoining) {
                    Text("关闭")
                }
            }

            OutlinedTextField(
                value = rawInput,
                onValueChange = {
                    rawInput = it
                    invalidatePreview()
                    errorMessage = null
                },
                label = { Text("邀请链接 (/join#token=...) 或口令") },
                maxLines = 3,
                modifier = Modifier.fillMaxWidth(),
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(
                    enabled = !isLoadingPreview && !isJoining,
                    onClick = {
                        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                        val pasted = clipboard.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString()?.trim()
                        if (!pasted.isNullOrEmpty()) {
                            rawInput = pasted
                            invalidatePreview()
                            errorMessage = null
                        }
                    },
                ) {
                    Text("从剪贴板粘贴")
                }

                FilledTonalButton(
                    onClick = { loadPreview() },
                    enabled = extractedToken != null && !isLoadingPreview && !isJoining,
                ) {
                    if (isLoadingPreview) {
                        CircularProgressIndicator(modifier = Modifier.size(15.dp), strokeWidth = 2.dp)
                        Spacer(modifier = Modifier.width(6.dp))
                    }
                    Text(if (isLoadingPreview) "核验中…" else "核验邀请详情")
                }
            }

            val info = if (previewMatchesCurrent) preview else null
            val token = extractedToken
            if (info != null && token != null) {
                val boundUid = previewForUid
                val boundSessionId = previewForSessionId
                Surface(
                    color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f),
                    shape = RoundedCornerShape(16.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            AndroidMemberAvatar(
                                displayName = info.ownerDisplayName ?: "协作者",
                                uid = info.listId,
                                size = 40.dp,
                                avatarUrl = info.ownerAvatarUrl,
                            )
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                info.ownerDisplayName?.takeIf { it.isNotBlank() }?.let { owner ->
                                    Text(
                                        text = "$owner 邀请你加入",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                Text(
                                    text = info.listTitle,
                                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }

                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Surface(
                                color = MaterialTheme.colorScheme.primary.copy(alpha = 0.12f),
                                shape = CircleShape,
                            ) {
                                Text(
                                    text = "成员 ${info.memberCount}/${info.maxMembers}",
                                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                    color = MaterialTheme.colorScheme.primary,
                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                                )
                            }
                            Text(
                                text = SharedPresentationFormatter.formatExpiryDetail(info.expiresAt),
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }

                        Button(
                            enabled = !isJoining,
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.fillMaxWidth(),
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
                            Text(if (isJoining) "加入中…" else if (info.alreadyMember) "进入共享清单" else "确认加入共享清单")
                        }
                    }
                }
            }

            errorMessage?.let { msg ->
                Text(msg, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SharedHelpDialog(
    isAuthenticated: Boolean,
    onDismiss: () -> Unit,
    onOpenSignIn: () -> Unit,
    onOpenCreate: () -> Unit,
    onOpenJoin: () -> Unit,
) {
    val helpSheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = helpSheetState,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "共享项目清单使用指南",
                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                    )
                    Text(
                        text = "不用学 GitHub Issue，发个链接就能一起推进待办",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                TextButton(onClick = onDismiss) {
                    Text("关闭")
                }
            }

            Surface(
                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f),
                shape = RoundedCornerShape(16.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("三步开始协作", fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.labelLarge)
                    HelpStepRow("1", "创建或复制清单", "在总览页「共享项目清单」新建空白清单，或从个人清单带降级预览复制基础待办。")
                    HelpStepRow("2", "生成并分享邀请链接", "进入清单点击右上角分享图标，生成 /join#token=... 链接并复制或通过系统分享发出。")
                    HelpStepRow("3", "伙伴加入一起推进", "协作者点击「通过链接加入」粘贴链接或口令，核验后即可互相指派与勾选完成。")
                }
            }

            Surface(
                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f),
                shape = RoundedCornerShape(16.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("权限分工", fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.labelLarge)
                        Text(
                            text = "所有成员都能新增、修改、完成和指派待办。普通成员默认只能删除自己创建的待办。拥有者和管理员可以删除任意待办、管理邀请和移除普通成员。仅拥有者可以授权或撤销管理员、调整清单设置和解散清单。",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("隐私与数据隔离", fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.labelLarge)
                        Text(
                            text = "共享待办仅包含标题、状态、重要度、纯文本备注、截止日期、子步骤与 HTTP(S) 链接；不读取个人「我的一天」、重复规则、本地闹钟提醒、小组件、COS 附件或 JSON 备份。",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }

            if (isAuthenticated) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    FilledTonalButton(
                        onClick = {
                            onDismiss()
                            onOpenJoin()
                        },
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.weight(1f),
                    ) {
                        Text("链接加入")
                    }
                    Button(
                        onClick = {
                            onDismiss()
                            onOpenCreate()
                        },
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.weight(1f),
                    ) {
                        Text("新建共享清单")
                    }
                }
            } else {
                Button(
                    onClick = {
                        onDismiss()
                        onOpenSignIn()
                    },
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("去登录开启")
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun SharedGroupTagsDialog(
    listId: String,
    snapshot: SharedListSnapshot,
    repository: SharedListsRepository,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val currentGroupTags = remember(snapshot.list.groupTags) {
        TodoTagHelper.normalizeGroupTags(snapshot.list.groupTags)
    }
    val listTags = remember(snapshot.tasks) {
        TodoTagHelper.tagCountsFromLists(
            snapshot.tasks.filter { it.deletedAt == null }.map { it.value?.tags.orEmpty() },
        ).map { it.first }
    }
    val knownTags = remember(currentGroupTags, listTags) {
        TodoTagHelper.normalizeGroupTags(currentGroupTags + listTags)
    }

    var draftGroupTags by remember(listId, currentGroupTags) { mutableStateOf(currentGroupTags) }
    var newTagInput by remember { mutableStateOf("") }
    var renameFromTag by remember(listId, knownTags) {
        mutableStateOf(knownTags.firstOrNull().orEmpty())
    }
    var renameToTag by remember { mutableStateOf("") }
    var fromMenuExpanded by remember { mutableStateOf(false) }
    var isSavingGroups by remember { mutableStateOf(false) }
    var isRenamingTag by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var statusMessage by remember { mutableStateOf<String?>(null) }

    val pinnedKeys = remember(draftGroupTags) {
        draftGroupTags.map { TodoTagHelper.tagKey(it) }.toSet()
    }
    val unpinnedSuggestions = remember(listTags, pinnedKeys) {
        listTags.filter { TodoTagHelper.tagKey(it) !in pinnedKeys }
    }
    val normalizedTarget = remember(renameToTag) {
        TodoTagHelper.normalizeSingle(renameToTag, maxCodePoints = TodoTagHelper.MAX_LENGTH)
    }
    val willMerge = remember(renameFromTag, normalizedTarget, knownTags) {
        if (renameFromTag.isEmpty() || normalizedTarget.isEmpty()) return@remember false
        val toKey = TodoTagHelper.tagKey(normalizedTarget)
        val fromKey = TodoTagHelper.tagKey(renameFromTag)
        toKey != fromKey && knownTags.any { TodoTagHelper.tagKey(it) == toKey }
    }

    fun addDraftGroupTag(raw: String) {
        val clean = TodoTagHelper.normalizeSingle(raw, maxCodePoints = TodoTagHelper.MAX_LENGTH)
        if (clean.isEmpty()) return
        if (draftGroupTags.any { TodoTagHelper.tagKey(it) == TodoTagHelper.tagKey(clean) }) {
            if (raw == newTagInput) newTagInput = ""
            return
        }
        if (draftGroupTags.size >= TodoTagHelper.MAX_GROUP_TAGS) {
            errorMessage = "最多支持置顶 ${TodoTagHelper.MAX_GROUP_TAGS} 个分组标签"
            return
        }
        draftGroupTags = draftGroupTags + clean
        if (raw == newTagInput) newTagInput = ""
        errorMessage = null
    }

    AlertDialog(
        onDismissRequest = { if (!isSavingGroups && !isRenamingTag) onDismiss() },
        title = { Text("管理分组标签") },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = "所有成员均可管理置顶分组顺序或原子重命名/合并标签；「平铺 / 按标签分组」视图偏好仅保存在各自设备本地。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )

                errorMessage?.let { msg ->
                    Text(msg, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                }
                statusMessage?.let { msg ->
                    Text(msg, color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.bodySmall)
                }

                Text(
                    text = "置顶分组标签（${draftGroupTags.size}/${TodoTagHelper.MAX_GROUP_TAGS}）",
                    style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                )

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    OutlinedTextField(
                        value = newTagInput,
                        onValueChange = { newTagInput = it },
                        placeholder = { Text("如：前端、Android、P0") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                    )
                    Button(
                        enabled = TodoTagHelper.normalizeSingle(newTagInput, maxCodePoints = TodoTagHelper.MAX_LENGTH).isNotEmpty() && !isSavingGroups,
                        onClick = { addDraftGroupTag(newTagInput) },
                    ) {
                        Text("添加")
                    }
                }

                if (unpinnedSuggestions.isNotEmpty()) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        unpinnedSuggestions.forEach { tag ->
                            FilterChip(
                                selected = false,
                                onClick = { addDraftGroupTag(tag) },
                                label = { Text("+ $tag") },
                            )
                        }
                    }
                }

                if (draftGroupTags.isEmpty()) {
                    Text(
                        text = "暂无置顶分组标签；在「按标签分组」视图下将按待办首个标签自动归组。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        draftGroupTags.forEachIndexed { idx, tag ->
                            Surface(
                                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f),
                                shape = RoundedCornerShape(10.dp),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 10.dp, vertical = 6.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(8.dp)
                                            .clip(CircleShape)
                                            .background(tagAccent(tag)),
                                    )
                                    Text(
                                        text = tag,
                                        style = MaterialTheme.typography.bodyMedium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    TextButton(
                                        enabled = idx > 0 && !isSavingGroups,
                                        onClick = {
                                            val next = draftGroupTags.toMutableList()
                                            val item = next.removeAt(idx)
                                            next.add(idx - 1, item)
                                            draftGroupTags = next
                                        },
                                    ) { Text("上移") }
                                    TextButton(
                                        enabled = idx < draftGroupTags.lastIndex && !isSavingGroups,
                                        onClick = {
                                            val next = draftGroupTags.toMutableList()
                                            val item = next.removeAt(idx)
                                            next.add(idx + 1, item)
                                            draftGroupTags = next
                                        },
                                    ) { Text("下移") }
                                    IconButton(
                                        enabled = !isSavingGroups,
                                        onClick = {
                                            draftGroupTags = draftGroupTags.filterIndexed { index, _ -> index != idx }
                                        },
                                    ) {
                                        Icon(painterResource(R.drawable.ic_close), contentDescription = "移除", modifier = Modifier.size(16.dp))
                                    }
                                }
                            }
                        }
                    }
                }

                Button(
                    enabled = !isSavingGroups && !isRenamingTag,
                    onClick = {
                        scope.launch {
                            isSavingGroups = true
                            errorMessage = null
                            statusMessage = null
                            try {
                                val updated = repository.updateSharedListGroupTags(listId, draftGroupTags)
                                draftGroupTags = TodoTagHelper.normalizeGroupTags(updated.groupTags)
                                statusMessage = "已保存共享分组标签"
                            } catch (e: Exception) {
                                errorMessage = e.message ?: "保存分组标签失败"
                            } finally {
                                isSavingGroups = false
                            }
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(if (isSavingGroups) "保存中…" else "保存分组顺序")
                }

                if (knownTags.isNotEmpty()) {
                    HorizontalDivider()
                    Text(
                        text = "重命名 / 合并标签（全清单原子更新）",
                        style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                    )
                    Box {
                        OutlinedButton(
                            onClick = { fromMenuExpanded = true },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(if (renameFromTag.isEmpty()) "选择原标签" else "原标签：$renameFromTag")
                        }
                        DropdownMenu(
                            expanded = fromMenuExpanded,
                            onDismissRequest = { fromMenuExpanded = false },
                        ) {
                            knownTags.forEach { tag ->
                                DropdownMenuItem(
                                    text = { Text(tag) },
                                    onClick = {
                                        renameFromTag = tag
                                        fromMenuExpanded = false
                                    },
                                )
                            }
                        }
                    }
                    OutlinedTextField(
                        value = renameToTag,
                        onValueChange = { renameToTag = it },
                        label = { Text("新标签名") },
                        placeholder = { Text("输入目标标签名（已有则合并）") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (willMerge) {
                        Text(
                            text = "将把「$renameFromTag」合并到已有标签「$normalizedTarget」并自动去重。",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.primary,
                        )
                    }
                    OutlinedButton(
                        enabled = !isRenamingTag && !isSavingGroups && renameFromTag.isNotEmpty() && normalizedTarget.isNotEmpty() && renameFromTag != normalizedTarget,
                        onClick = {
                            scope.launch {
                                isRenamingTag = true
                                errorMessage = null
                                statusMessage = null
                                try {
                                    val res = repository.renameSharedListTag(listId, renameFromTag, normalizedTarget)
                                    renameFromTag = res.toTag
                                    renameToTag = ""
                                    statusMessage = "已更新「${res.fromTag}」→「${res.toTag}」（影响 ${res.updatedTaskCount} 项）"
                                } catch (e: Exception) {
                                    errorMessage = e.message ?: "重命名标签失败"
                                } finally {
                                    isRenamingTag = false
                                }
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(if (isRenamingTag) "应用中…" else "应用重命名 / 合并")
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = !isSavingGroups && !isRenamingTag,
                onClick = onDismiss,
            ) {
                Text("关闭")
            }
        },
    )
}

@Composable
private fun HelpStepRow(number: String, title: String, detail: String) {
    Row(
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .size(22.dp)
                .clip(CircleShape)
                .background(MaterialTheme.colorScheme.primary),
        ) {
            Text(
                text = number,
                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold),
                color = MaterialTheme.colorScheme.onPrimary,
            )
        }
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium))
            Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}
