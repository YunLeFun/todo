package `fun`.yunle.todo.ui

import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import `fun`.yunle.todo.data.shared.SharedListSummary
import `fun`.yunle.todo.data.shared.SharedListsRepository
import `fun`.yunle.todo.data.shared.SharedListsUiState
import `fun`.yunle.todo.data.shared.SharedTaskValue
import `fun`.yunle.todo.data.shared.SharedTaskDueDate
import `fun`.yunle.todo.data.model.SmartAddRouting
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.quickAddLists
import `fun`.yunle.todo.data.model.TodoTagHelper
import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SuggestionChip
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.TimePicker
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import `fun`.yunle.todo.R
import `fun`.yunle.todo.auth.AuthStatus
import `fun`.yunle.todo.auth.TodoAuthManager
import `fun`.yunle.todo.data.PreparedSmartAddImage
import `fun`.yunle.todo.data.SmartAddImageCoordinator
import `fun`.yunle.todo.data.SmartAddImageProcessor
import `fun`.yunle.todo.data.launchWithGuaranteedCleanup
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.model.DirectDraftParseResult
import `fun`.yunle.todo.data.model.SmartAddDraft
import `fun`.yunle.todo.data.model.TodoSmartAddImageCapability
import java.io.File
import java.time.LocalDate
import java.util.Locale
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private enum class SmartAddMembershipState {
    UNKNOWN,
    CHECKING,
    MEMBER,
    NOT_MEMBER,
    UNAVAILABLE,
}

private const val SMART_ADD_MAX_INPUT_LENGTH = 2000

private val SMART_ADD_EXAMPLES = listOf(
    "明早 9 点开会并标为重要，顺便买牛奶",
    "本周五前交月报，周六上午 10 点看牙医",
    "今晚 8 点跑步，给妈妈打个电话",
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SmartAddSheet(
    origin: TodoFilter,
    preset: String?,
    shared: SharedListsRepository?,
    inventory: SharedListsUiState,
    repository: TodoRepository,
    authManager: TodoAuthManager,
    initialText: String = "",
    expectedUid: String? = null,
    expectedSessionId: String? = null,
    onStartLogin: () -> Unit,
    onDismiss: () -> Unit,
    onPartialSave: () -> Unit = {},
    onSaved: (count: Int) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val authSnapshot by authManager.snapshot.collectAsState()
    val repoSnapshot by repository.snapshot.collectAsState()
    val targetLists = remember(repoSnapshot.lists, repoSnapshot.tasks) {
        quickAddLists(repoSnapshot.lists, repoSnapshot.tasks)
    }

    val start = remember { origin }

    fun route(draft: SmartAddDraft): SmartAddDraft {
        val parsedTitle = TodoTagHelper.parseQuickAddTags(draft.title)
        val sharedId = (start as? TodoFilter.SharedList)?.listId
        val targetId = sharedId
            ?: (start as? TodoFilter.CustomList)?.listId
            ?: SmartAddRouting.suggestList(
                title = draft.title,
                personalLists = repoSnapshot.lists.map { it.id to it.value.title },
            )
        val membership = sharedId?.let { id ->
            inventory.snapshotsByListId[id]?.list?.membershipInstanceId
                ?: inventory.lists.firstOrNull { it.id == id }?.membershipInstanceId
                ?: ""
        }
        val candidates = if (sharedId != null) {
            val snapshot = inventory.snapshotsByListId[sharedId]
            snapshot?.list?.groupTags.orEmpty() + snapshot?.tasks.orEmpty().flatMap { it.value?.tags.orEmpty() }
        } else {
            repoSnapshot.tasks.filter { it.value.listId == targetId }.flatMap { it.value.tags }
        }
        val inherited = SmartAddRouting.suggestTags(
            title = draft.title,
            candidateTags = candidates,
            explicitTags = parsedTitle.tags,
            presetTag = preset,
        )
        return draft.copy(
            targetList = targetId,
            membership = membership,
            time = if (membership != null) "" else draft.time,
            inherited = inherited,
        )
    }

    var targetUid by rememberSaveable { mutableStateOf(expectedUid ?: authSnapshot.uid) }
    var targetSessionId by rememberSaveable { mutableStateOf(expectedSessionId ?: authSnapshot.sessionId) }
    var text by remember { mutableStateOf(initialText) }
    var drafts by remember { mutableStateOf<List<SmartAddDraft>>(emptyList()) }
    var draftsFromDirectAdd by remember { mutableStateOf(false) }
    var totalSavedCount by remember { mutableStateOf(0) }
    var busy by remember { mutableStateOf(false) }
    var insufficient by remember { mutableStateOf<String?>(null) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var membershipState by remember { mutableStateOf(SmartAddMembershipState.UNKNOWN) }
    var cloudImageCapability by remember { mutableStateOf<TodoSmartAddImageCapability?>(null) }
    var preflightDeferred by remember { mutableStateOf<Deferred<SmartAddMembershipState>?>(null) }
    val imageCoordinator = remember { SmartAddImageCoordinator() }
    var attachedImage by remember { mutableStateOf<PreparedSmartAddImage?>(null) }
    var attachedImageName by remember { mutableStateOf("") }
    var imageProcessing by remember { mutableStateOf(false) }
    var pendingCameraPath by rememberSaveable { mutableStateOf<String?>(null) }

    var datePickerDraftId by remember { mutableStateOf<String?>(null) }
    var timePickerDraftId by remember { mutableStateOf<String?>(null) }

    val cloudImageEnabled =
        membershipState == SmartAddMembershipState.MEMBER && cloudImageCapability?.enabled == true
    val canDirectAdd = !busy &&
        !imageProcessing &&
        authSnapshot.status == AuthStatus.AUTHENTICATED &&
        attachedImage == null &&
        text.length <= SMART_ADD_MAX_INPUT_LENGTH &&
        text.trim().isNotEmpty()
    val canRecognize = !busy &&
        !imageProcessing &&
        text.length <= SMART_ADD_MAX_INPUT_LENGTH &&
        membershipState != SmartAddMembershipState.NOT_MEMBER &&
        (text.trim().isNotEmpty() || (attachedImage != null && cloudImageEnabled))

    fun createDirectDrafts() {
        if (!canDirectAdd) return
        errorMessage = null
        insufficient = null
        when (val parsed = SmartAddRouting.parseDirectDraftTitles(text)) {
            is DirectDraftParseResult.Error -> {
                errorMessage = parsed.message
            }
            is DirectDraftParseResult.Success -> {
                totalSavedCount = 0
                draftsFromDirectAdd = true
                drafts = parsed.titles.map { route(SmartAddDraft(title = it)) }
            }
        }
    }

    fun cameraCacheDir(): File = File(context.cacheDir, "smart_add_camera").apply { mkdirs() }

    fun cleanupCameraFile(path: String?) {
        if (path.isNullOrBlank()) return
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            runCatching { File(path).delete() }
        }
    }

    fun syncCoordinatorState() {
        attachedImage = imageCoordinator.attachedImage
        attachedImageName = imageCoordinator.attachedImageName
        imageProcessing = imageCoordinator.isProcessing
    }

    fun clearImage() {
        imageCoordinator.clear()
        syncCoordinatorState()
    }

    fun dismissSheet() {
        clearImage()
        cloudImageCapability = null
        cleanupCameraFile(pendingCameraPath)
        pendingCameraPath = null
        onDismiss()
    }

    fun isCurrentSession(expectedUid: String, expectedSessionId: String?): Boolean =
        authSnapshot.status == AuthStatus.AUTHENTICATED &&
            authSnapshot.uid == expectedUid &&
            authSnapshot.sessionId == expectedSessionId &&
            repoSnapshot.activeUid == expectedUid

    fun processSelectedImage(
        name: String,
        onCleanup: (() -> Unit)? = null,
        loader: suspend () -> PreparedSmartAddImage,
    ): Boolean {
        val cleanup = { onCleanup?.invoke() ?: Unit }
        if (busy) {
            cleanup()
            return false
        }
        val uid = authSnapshot.uid
        val sessionId = authSnapshot.sessionId
        if (authSnapshot.status != AuthStatus.AUTHENTICATED || uid.isNullOrBlank() || repoSnapshot.activeUid != uid) {
            errorMessage = "请先登录会员账号"
            cleanup()
            return false
        }
        if (membershipState != SmartAddMembershipState.MEMBER || cloudImageCapability?.enabled != true) {
            errorMessage = "当前服务端暂未开启云端识图功能"
            cleanup()
            return false
        }
        val ticket = imageCoordinator.beginAcquisition(uid, sessionId)
        syncCoordinatorState()
        errorMessage = null
        val job = launchWithGuaranteedCleanup(
            scope = scope,
            accepted = true,
            onCleanup = cleanup,
        ) {
            try {
                val prepared = loader()
                if (!isCurrentSession(uid, sessionId)) {
                    return@launchWithGuaranteedCleanup
                }
                if (imageCoordinator.complete(ticket, prepared, name, authSnapshot.uid, authSnapshot.sessionId)) {
                    syncCoordinatorState()
                }
            } catch (e: Exception) {
                if (imageCoordinator.isValid(ticket, authSnapshot.uid, authSnapshot.sessionId) &&
                    isCurrentSession(uid, sessionId)
                ) {
                    errorMessage = e.message?.takeIf { it.isNotBlank() } ?: "图片处理失败，请更换图片重试"
                }
            } finally {
                imageCoordinator.finish(ticket)
                imageProcessing = imageCoordinator.isProcessing
            }
        }
        return job != null
    }

    val galleryLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickVisualMedia(),
    ) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        processSelectedImage("相册图片") {
            SmartAddImageProcessor.prepareFromUri(context, uri, cloudImageCapability?.maxImageBytes)
        }
    }

    val cameraLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.TakePicture(),
    ) { success ->
        val path = pendingCameraPath
        pendingCameraPath = null
        if (path.isNullOrBlank()) return@rememberLauncherForActivityResult
        if (!success) {
            cleanupCameraFile(path)
            return@rememberLauncherForActivityResult
        }
        processSelectedImage(
            name = "拍照图片",
            onCleanup = { cleanupCameraFile(path) },
        ) {
            withContext(Dispatchers.IO) {
                val bytes = SmartAddImageProcessor.readBoundedBytes(File(path))
                SmartAddImageProcessor.prepareFromBytes(bytes, cloudImageCapability?.maxImageBytes)
            }
        }
    }

    LaunchedEffect(Unit) {
        withContext(Dispatchers.IO) {
            val cutoff = System.currentTimeMillis() - 3_600_000L
            cameraCacheDir().listFiles()?.forEach { file ->
                if (file.absolutePath != pendingCameraPath && file.lastModified() < cutoff) {
                    file.delete()
                }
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

    fun startPreflight(force: Boolean = false): Deferred<SmartAddMembershipState> {
        if (!force) {
            preflightDeferred?.let { return it }
        } else {
            preflightDeferred?.cancel()
        }
        val uid = authSnapshot.uid
        val sessionId = authSnapshot.sessionId
        if (authSnapshot.status != AuthStatus.AUTHENTICATED || uid.isNullOrBlank() || repoSnapshot.activeUid != uid) {
            membershipState = SmartAddMembershipState.UNKNOWN
            cloudImageCapability = null
            return scope.async { SmartAddMembershipState.UNKNOWN }.also { preflightDeferred = it }
        }
        membershipState = SmartAddMembershipState.CHECKING
        val deferred = scope.async {
            try {
                val access = repository.fetchFreshEntitlements(expectedUid = uid, expectedSessionId = sessionId)
                if (!isCurrentSession(uid, sessionId)) {
                    SmartAddMembershipState.UNKNOWN
                } else {
                    val resolved = when {
                        access.tier == "member" && access.membershipActive && access.membershipStatus == "active" ->
                            SmartAddMembershipState.MEMBER
                        access.membershipStatus == "unavailable" ->
                            SmartAddMembershipState.UNAVAILABLE
                        else ->
                            SmartAddMembershipState.NOT_MEMBER
                    }
                    cloudImageCapability = if (resolved == SmartAddMembershipState.MEMBER) {
                        access.smartAddImage ?: TodoSmartAddImageCapability(
                            enabled = false,
                            maxImageBytes = SmartAddImageProcessor.CLIENT_MAX_IMAGE_BYTES.toLong(),
                        )
                    } else {
                        null
                    }
                    if (cloudImageCapability?.enabled != true && attachedImage != null) {
                        clearImage()
                    }
                    membershipState = resolved
                    resolved
                }
            } catch (_: Exception) {
                membershipState = SmartAddMembershipState.UNAVAILABLE
                cloudImageCapability = null
                preflightDeferred = null
                SmartAddMembershipState.UNAVAILABLE
            }
        }
        preflightDeferred = deferred
        return deferred
    }

    LaunchedEffect(authSnapshot.status, authSnapshot.uid, authSnapshot.sessionId, repoSnapshot.activeUid) {
        val currentTargetUid = targetUid
        if (currentTargetUid != null) {
            if (
                authSnapshot.status != AuthStatus.AUTHENTICATED ||
                authSnapshot.uid != currentTargetUid ||
                authSnapshot.sessionId != targetSessionId ||
                repoSnapshot.activeUid != currentTargetUid
            ) {
                dismissSheet()
                return@LaunchedEffect
            }
        } else if (
            authSnapshot.status == AuthStatus.AUTHENTICATED &&
            !authSnapshot.uid.isNullOrBlank() &&
            repoSnapshot.activeUid == authSnapshot.uid
        ) {
            targetUid = authSnapshot.uid
            targetSessionId = authSnapshot.sessionId
        }
    }

    LaunchedEffect(targetUid, targetSessionId, authSnapshot.status, repoSnapshot.activeUid) {
        if (
            authSnapshot.status == AuthStatus.AUTHENTICATED &&
            !targetUid.isNullOrBlank() &&
            repoSnapshot.activeUid == targetUid
        ) {
            startPreflight(force = true)
        } else {
            membershipState = SmartAddMembershipState.UNKNOWN
            cloudImageCapability = null
            clearImage()
        }
    }

    fun recognize() {
        if (busy || imageProcessing) return
        val uid = targetUid
        val sessionId = targetSessionId
        if (authSnapshot.status != AuthStatus.AUTHENTICATED || uid.isNullOrBlank()) {
            errorMessage = "请先登录会员账号"
            return
        }
        val textSnapshot = text.trim()
        val rawLengthSnapshot = text.length
        val imageSnapshot = attachedImage
        if (rawLengthSnapshot > SMART_ADD_MAX_INPUT_LENGTH) {
            errorMessage = "补充说明不能超过 $SMART_ADD_MAX_INPUT_LENGTH 个字符"
            return
        }
        if (imageSnapshot == null && textSnapshot.isEmpty()) {
            errorMessage = "请输入 1 到 $SMART_ADD_MAX_INPUT_LENGTH 个字符或选择一张图片"
            return
        }

        busy = true
        errorMessage = null
        totalSavedCount = 0
        scope.launch {
            try {
                val resolvedMembership = when {
                    membershipState == SmartAddMembershipState.MEMBER && (imageSnapshot == null || cloudImageCapability != null) ->
                        SmartAddMembershipState.MEMBER
                    membershipState == SmartAddMembershipState.NOT_MEMBER ->
                        SmartAddMembershipState.NOT_MEMBER
                    else ->
                        (preflightDeferred ?: startPreflight(force = true)).await()
                }
                if (!isCurrentSession(uid, sessionId)) {
                    dismissSheet()
                    return@launch
                }
                if (resolvedMembership != SmartAddMembershipState.MEMBER) {
                    errorMessage = if (resolvedMembership == SmartAddMembershipState.UNAVAILABLE) {
                        "暂时无法验证会员身份，请稍后重试"
                    } else {
                        "智能添加仅限会员使用"
                    }
                    return@launch
                }
                if (imageSnapshot != null && cloudImageCapability?.enabled != true) {
                    errorMessage = "当前服务端暂未开启云端识图功能"
                    return@launch
                }

                val todayKey = TodoDateUtils.todayKey()
                val requestId = UUID.randomUUID().toString().lowercase(Locale.US)
                val tasks = repository.smartAdd(
                    text = textSnapshot.ifEmpty { null },
                    today = todayKey,
                    requestId = requestId,
                    expectedUid = uid,
                    expectedSessionId = sessionId,
                    image = imageSnapshot?.dataUrl,
                )
                if (!isCurrentSession(uid, sessionId)) {
                    dismissSheet()
                    return@launch
                }
                draftsFromDirectAdd = false
                drafts = tasks.map(::route)
            } catch (e: Exception) {
                if (!isCurrentSession(uid, sessionId)) return@launch
                errorMessage = e.message?.takeIf { it.isNotBlank() } ?: "识别失败，请稍后重试"
                insufficient = errorMessage.takeIf {
                    e is `fun`.yunle.todo.data.sync.TodoApiException && e.status == 402 && e.code == "ai_points_insufficient"
                }
            } finally {
                busy = false
            }
        }
    }

    fun saveDrafts() {
        if (busy || drafts.isEmpty()) return
        val uid = targetUid
        if (uid.isNullOrBlank() || !isCurrentSession(uid, targetSessionId)) {
            onDismiss()
            return
        }
        if (drafts.any { !it.isValid() }) {
            errorMessage = "请确保每条待办标题非空且不超过 200 个字符"
            return
        }

        busy = true
        errorMessage = null
        if (drafts.any { it.membership == null && it.time.isNotEmpty() }) {
            ensureNotificationPermissionIfNeeded()
        }

        scope.launch {
            var attemptSaved = 0
            var attemptPersonalSaved = 0
            var completedAll = false
            try {
                while (drafts.isNotEmpty()) {
                    if (!isCurrentSession(uid, targetSessionId)) return@launch
                    val draft = drafts.first()
                    val parsed = TodoTagHelper.parseQuickAddTags(draft.title)
                    require(parsed.title.isNotEmpty()) { "请输入待办标题" }
                    val tags = SmartAddRouting.normalizeCombinedTags(parsed.tags, draft.inherited)
                    val id = draft.targetList
                    val membership = draft.membership
                    if (membership != null) {
                        val liveState = shared?.state?.value
                        val currentMembership = id?.let { listId ->
                            liveState?.snapshotsByListId?.get(listId)?.list?.membershipInstanceId
                                ?: liveState?.lists?.firstOrNull { it.id == listId }?.membershipInstanceId
                        }
                        require(shared != null && id != null && membership.isNotEmpty() && currentMembership == membership) {
                            "共享清单成员状态已改变，请重新选择清单"
                        }
                        val value = SharedTaskValue(
                            title = parsed.title,
                            status = "notStarted",
                            importance = if (draft.important) "high" else "normal",
                            tags = tags,
                            dueDateTime = draft.date.takeIf { it.isNotEmpty() }?.let { SharedTaskDueDate("${it}T00:00:00", "UTC") },
                        )
                        shared.mutateTask(
                            listId = id,
                            taskId = draft.taskId,
                            expectedVersion = 0,
                            value = value,
                            mutationId = draft.mutationId,
                            expectedUid = uid,
                            expectedSessionId = targetSessionId,
                            expectedMembershipInstanceId = membership,
                        )
                    } else {
                        require(id == null || repository.snapshot.value.lists.any { it.id == id }) {
                            "清单已移除，请重新选择"
                        }
                        val reminder = draft.toReminderDateTime()
                        check(
                            repository.createTask(
                                title = parsed.title,
                                listId = id,
                                tags = tags,
                                important = draft.important,
                                dueDateKey = draft.date.ifEmpty { null },
                                reminderDateTime = reminder,
                                isReminderOn = reminder != null,
                            ) != null,
                        ) { "保存失败，请检查剩余待办后重试" }
                        attemptPersonalSaved++
                    }
                    if (!isCurrentSession(uid, targetSessionId)) return@launch
                    drafts = drafts.drop(1)
                    attemptSaved++
                    totalSavedCount++
                }
                completedAll = true
                val savedTotal = totalSavedCount
                totalSavedCount = 0
                onSaved(savedTotal)
            } catch (e: Exception) {
                if (isCurrentSession(uid, targetSessionId)) {
                    val detail = e.message?.takeIf { it.isNotBlank() } ?: "保存失败，请重试"
                    errorMessage = SmartAddRouting.formatPartialSaveError(attemptSaved, drafts.size, detail)
                }
            } finally {
                if (!completedAll && attemptPersonalSaved > 0 && isCurrentSession(uid, targetSessionId)) {
                    onPartialSave()
                }
                busy = false
            }
        }
    }

    ModalBottomSheet(
        onDismissRequest = { if (!busy) dismissSheet() },
        sheetState = sheetState,
        containerColor = MaterialTheme.colorScheme.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .imePadding(),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(36.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(MaterialTheme.colorScheme.primary.copy(alpha = 0.14f)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_sparkles),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(18.dp),
                    )
                }
                Column(modifier = Modifier.weight(1f)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = if (drafts.isEmpty()) "智能添加" else "核对待办",
                            style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                        )
                        Surface(
                            shape = CircleShape,
                            color = MaterialTheme.colorScheme.primary.copy(alpha = 0.14f),
                        ) {
                            Text(
                                text = "会员",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                            )
                        }
                    }
                    Text(
                        text = if (drafts.isEmpty()) {
                            "文字、语音或图片，自动拆分为待办"
                        } else {
                            "核对清单和标签后添加"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                IconButton(
                    onClick = ::dismissSheet,
                    enabled = !busy,
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_close),
                        contentDescription = "关闭",
                    )
                }
            }

            HorizontalDivider(
                color = MaterialTheme.colorScheme.outlineVariant,
                modifier = Modifier.padding(top = 8.dp),
            )

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = false)
                    .heightIn(max = 480.dp)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 14.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (authSnapshot.status != AuthStatus.AUTHENTICATED) {
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(20.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text(
                                text = "智能添加仅限会员使用",
                                style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                            )
                            Text(
                                text = "请先登录云乐坊账号，再输入需要拆解的待办内容。",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                textAlign = TextAlign.Center,
                            )
                            Button(onClick = onStartLogin) {
                                Text("登录云乐坊账号")
                            }
                        }
                    }
                } else if (drafts.isEmpty()) {
                    if (membershipState == SmartAddMembershipState.NOT_MEMBER) {
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.5f),
                            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text(
                                        text = "智能添加仅对会员账号开放",
                                        style = MaterialTheme.typography.labelLarge,
                                    )
                                    Text(
                                        text = "开通或续费会员后可点击重新检查。",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                OutlinedButton(
                                    onClick = { startPreflight(force = true) },
                                    enabled = !busy,
                                ) {
                                    Text("重新检查")
                                }
                            }
                        }
                    }

                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.35f),
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(modifier = Modifier.fillMaxWidth()) {
                            TextField(
                                value = text,
                                onValueChange = { next ->
                                    if (next.length <= SMART_ADD_MAX_INPUT_LENGTH) {
                                        text = next
                                    }
                                    errorMessage = null
                                },
                                enabled = !busy,
                                minLines = 3,
                                maxLines = 7,
                                placeholder = {
                                    Text(
                                        if (attachedImage != null) {
                                            "补充说明（可选），如「只保留本周」…"
                                        } else {
                                            "输入待办、语音输入，或添加图片…"
                                        },
                                    )
                                },
                                colors = TextFieldDefaults.colors(
                                    focusedContainerColor = Color.Transparent,
                                    unfocusedContainerColor = Color.Transparent,
                                    disabledContainerColor = Color.Transparent,
                                    focusedIndicatorColor = Color.Transparent,
                                    unfocusedIndicatorColor = Color.Transparent,
                                    disabledIndicatorColor = Color.Transparent,
                                ),
                                modifier = Modifier.fillMaxWidth(),
                            )

                            val selectedImage = attachedImage
                            if (selectedImage != null) {
                                Surface(
                                    shape = RoundedCornerShape(10.dp),
                                    color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f),
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(start = 12.dp, end = 12.dp, bottom = 10.dp),
                                ) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        val previewBitmap = remember(selectedImage.previewBytes) {
                                            BitmapFactory.decodeByteArray(
                                                selectedImage.previewBytes,
                                                0,
                                                selectedImage.previewBytes.size,
                                            )?.asImageBitmap()
                                        }
                                        if (previewBitmap != null) {
                                            Image(
                                                bitmap = previewBitmap,
                                                contentDescription = attachedImageName,
                                                contentScale = ContentScale.Crop,
                                                modifier = Modifier
                                                    .size(44.dp)
                                                    .clip(RoundedCornerShape(8.dp)),
                                            )
                                        }
                                        Column(
                                            modifier = Modifier.weight(1f),
                                            verticalArrangement = Arrangement.spacedBy(2.dp),
                                        ) {
                                            Text(
                                                text = attachedImageName.ifBlank { "已选图片" },
                                                style = MaterialTheme.typography.labelLarge,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                            Text(
                                                text = "${selectedImage.width} × ${selectedImage.height} · ${maxOf(1, selectedImage.sizeBytes / 1024)} KB",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                        }
                                        IconButton(
                                            onClick = { clearImage() },
                                            enabled = !busy,
                                        ) {
                                            Icon(
                                                painter = painterResource(R.drawable.ic_close),
                                                contentDescription = "移除图片",
                                            )
                                        }
                                    }
                                }
                            }

                            HorizontalDivider(
                                color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f),
                            )

                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 8.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                TextButton(
                                    onClick = {
                                        galleryLauncher.launch(
                                            PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly),
                                        )
                                    },
                                    enabled = !busy && !imageProcessing && cloudImageEnabled,
                                ) {
                                    Icon(
                                        painter = painterResource(R.drawable.ic_image),
                                        contentDescription = null,
                                        modifier = Modifier.size(16.dp),
                                    )
                                    Spacer(Modifier.width(5.dp))
                                    Text(if (attachedImage == null) "相册" else "换图")
                                }
                                TextButton(
                                    onClick = {
                                        if (busy || imageProcessing || !cloudImageEnabled) return@TextButton
                                        errorMessage = null
                                        val file = File(cameraCacheDir(), "capture_${UUID.randomUUID()}.jpg")
                                        pendingCameraPath = file.absolutePath
                                        val uri = FileProvider.getUriForFile(
                                            context,
                                            "${context.packageName}.fileprovider",
                                            file,
                                        )
                                        runCatching { cameraLauncher.launch(uri) }.onFailure {
                                            cleanupCameraFile(pendingCameraPath)
                                            pendingCameraPath = null
                                            errorMessage = "当前设备无法打开相机"
                                        }
                                    },
                                    enabled = !busy && !imageProcessing && cloudImageEnabled,
                                ) {
                                    Icon(
                                        painter = painterResource(R.drawable.ic_camera),
                                        contentDescription = null,
                                        modifier = Modifier.size(16.dp),
                                    )
                                    Spacer(Modifier.width(5.dp))
                                    Text("拍照")
                                }
                                if (imageProcessing) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(16.dp),
                                        strokeWidth = 2.dp,
                                    )
                                } else if (cloudImageCapability?.enabled == false) {
                                    Text(
                                        text = "暂未开启识图",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                Spacer(Modifier.weight(1f))
                                if (text.isNotEmpty()) {
                                    Text(
                                        text = "${text.length} / $SMART_ADD_MAX_INPUT_LENGTH",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = if (text.length > SMART_ADD_MAX_INPUT_LENGTH) {
                                            MaterialTheme.colorScheme.error
                                        } else {
                                            MaterialTheme.colorScheme.onSurfaceVariant
                                        },
                                        modifier = Modifier.padding(end = 8.dp),
                                    )
                                }
                            }
                        }
                    }

                    if (text.trim().isEmpty() && attachedImage == null) {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(
                                text = "示例",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                SMART_ADD_EXAMPLES.forEach { sample ->
                                    SuggestionChip(
                                        onClick = {
                                            text = sample
                                            errorMessage = null
                                        },
                                        label = { Text(sample) },
                                    )
                                }
                            }
                        }
                    }
                } else {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = if (draftsFromDirectAdd) {
                                    "待添加 ${drafts.size} 条待办"
                                } else {
                                    "已识别 ${drafts.size} 条待办"
                                },
                                style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                            )
                            Surface(
                                shape = CircleShape,
                                color = MaterialTheme.colorScheme.surfaceVariant,
                            ) {
                                Text(
                                    text = "可逐条调整清单",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                                )
                            }
                        }
                        if (drafts.size < 20) {
                            TextButton(
                                onClick = {
                                    drafts = drafts + route(SmartAddDraft(title = ""))
                                },
                                enabled = !busy,
                            ) {
                                Text("+ 加一条")
                            }
                        }
                    }

                    drafts.forEach { draft ->
                        SmartDraftCard(
                            draft = draft,
                            enabled = !busy,
                            personalLists = targetLists,
                            sharedLists = inventory.lists,
                            onTitleChange = { nextTitle ->
                                val clipped = nextTitle.take(200)
                                drafts = drafts.map {
                                    if (it.id == draft.id) it.withEditedContent(title = clipped) else it
                                }
                                errorMessage = null
                            },
                            onToggleImportant = {
                                drafts = drafts.map {
                                    if (it.id == draft.id) it.withEditedContent(important = !it.important) else it
                                }
                            },
                            onTargetChange = { targetList, membership ->
                                drafts = drafts.map {
                                    if (it.id == draft.id) it.withTarget(targetList, membership) else it
                                }
                                errorMessage = null
                            },
                            onRemoveInheritedTag = { tag ->
                                drafts = drafts.map {
                                    if (it.id == draft.id) it.withEditedContent(inherited = it.inherited - tag) else it
                                }
                            },
                            onRemove = {
                                drafts = drafts.filterNot { it.id == draft.id }
                            },
                            onPickDate = { datePickerDraftId = draft.id },
                            onClearDate = {
                                drafts = drafts.map {
                                    if (it.id == draft.id) it.withDate(null) else it
                                }
                            },
                            onPickTime = { timePickerDraftId = draft.id },
                            onClearTime = {
                                drafts = drafts.map {
                                    if (it.id == draft.id) it.withEditedContent(time = "") else it
                                }
                            },
                        )
                    }
                }

                if (!errorMessage.isNullOrBlank()) {
                    val owner = targetUid
                    val ownerSession = targetSessionId
                    if (insufficient == errorMessage && owner != null && ownerSession != null) {
                        androidx.compose.runtime.key(targetUid, targetSessionId) {
                            BalanceRow(authManager, owner, ownerSession, actionOnly = true)
                        }
                    }
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.65f),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = errorMessage.orEmpty(),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onErrorContainer,
                            modifier = Modifier.padding(12.dp),
                        )
                    }
                }
            }

            if (authSnapshot.status == AuthStatus.AUTHENTICATED) {
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 20.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = when {
                            drafts.isEmpty() && attachedImage != null ->
                                "图片已去除位置等元数据，仅用于云端识别，不保存原图"
                            drafts.isEmpty() ->
                                "云端拆解，保存前可逐项核对"
                            else ->
                                "个人待办填写时间后将开启提醒"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )

                    if (drafts.isEmpty()) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            OutlinedButton(
                                onClick = { createDirectDrafts() },
                                enabled = canDirectAdd,
                                modifier = Modifier
                                    .weight(1f)
                                    .testTag("smart_add.direct_add_button"),
                            ) {
                                Text("直接添加")
                            }
                            Button(
                                onClick = { recognize() },
                                enabled = canRecognize,
                                modifier = Modifier.weight(1.4f),
                            ) {
                                if (busy) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(16.dp),
                                        strokeWidth = 2.dp,
                                        color = MaterialTheme.colorScheme.onPrimary,
                                    )
                                    Spacer(Modifier.width(8.dp))
                                    Text("正在拆解…")
                                } else {
                                    Icon(
                                        painter = painterResource(R.drawable.ic_sparkles),
                                        contentDescription = null,
                                        modifier = Modifier.size(18.dp),
                                    )
                                    Spacer(Modifier.width(6.dp))
                                    Text("开始识别")
                                }
                            }
                        }
                    } else {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            OutlinedButton(
                                onClick = {
                                    drafts = emptyList()
                                    draftsFromDirectAdd = false
                                    errorMessage = null
                                    totalSavedCount = 0
                                },
                                enabled = !busy,
                                modifier = Modifier.weight(1f),
                            ) {
                                Text("返回修改")
                            }
                            Button(
                                onClick = { saveDrafts() },
                                enabled = !busy && drafts.isNotEmpty() && drafts.all { it.isValid() },
                                modifier = Modifier.weight(1.4f),
                            ) {
                                if (busy) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(16.dp),
                                        strokeWidth = 2.dp,
                                        color = MaterialTheme.colorScheme.onPrimary,
                                    )
                                    Spacer(Modifier.width(8.dp))
                                    Text("正在添加…")
                                } else {
                                    Text("添加 ${drafts.size} 条待办")
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    val activeDateDraft = datePickerDraftId?.let { id -> drafts.firstOrNull { it.id == id } }
    if (activeDateDraft != null) {
        val todayKey = TodoDateUtils.todayKey()
        val pickerState = rememberDatePickerState(
            initialSelectedDateMillis = TodoDateUtils.dateKeyToUtcMidnightMillis(
                activeDateDraft.date.ifEmpty { todayKey },
            ),
        )
        DatePickerDialog(
            onDismissRequest = { datePickerDraftId = null },
            confirmButton = {
                TextButton(
                    onClick = {
                        val chosenKey = pickerState.selectedDateMillis?.let(TodoDateUtils::epochMillisToDateKey)
                        drafts = drafts.map {
                            if (it.id == activeDateDraft.id) it.withDate(chosenKey) else it
                        }
                        datePickerDraftId = null
                    },
                ) {
                    Text("确定")
                }
            },
            dismissButton = {
                TextButton(onClick = { datePickerDraftId = null }) {
                    Text("取消")
                }
            },
        ) {
            DatePicker(state = pickerState)
        }
    }

    val activeTimeDraft = timePickerDraftId?.let { id -> drafts.firstOrNull { it.id == id } }
    if (activeTimeDraft != null) {
        val initialParts = activeTimeDraft.time.split(":")
        val initialHour = initialParts.getOrNull(0)?.toIntOrNull() ?: 9
        val initialMinute = initialParts.getOrNull(1)?.toIntOrNull() ?: 0
        val timePickerState = rememberTimePickerState(
            initialHour = initialHour,
            initialMinute = initialMinute,
            is24Hour = true,
        )
        AlertDialog(
            onDismissRequest = { timePickerDraftId = null },
            title = { Text("选择提醒时间") },
            text = { TimePicker(state = timePickerState) },
            confirmButton = {
                TextButton(
                    onClick = {
                        val formatted = String.format(Locale.US, "%02d:%02d", timePickerState.hour, timePickerState.minute)
                        val todayKey = TodoDateUtils.todayKey()
                        drafts = drafts.map {
                            if (it.id == activeTimeDraft.id) it.withTime(formatted, todayKey) else it
                        }
                        timePickerDraftId = null
                    },
                ) {
                    Text("确定")
                }
            },
            dismissButton = {
                TextButton(onClick = { timePickerDraftId = null }) {
                    Text("取消")
                }
            },
        )
    }
}

@Composable
private fun SmartDraftCard(
    draft: SmartAddDraft,
    enabled: Boolean,
    personalLists: List<TodoListItem>,
    sharedLists: List<SharedListSummary>,
    onTitleChange: (String) -> Unit,
    onToggleImportant: () -> Unit,
    onTargetChange: (targetList: String?, membership: String?) -> Unit,
    onRemoveInheritedTag: (String) -> Unit,
    onRemove: () -> Unit,
    onPickDate: () -> Unit,
    onClearDate: () -> Unit,
    onPickTime: () -> Unit,
    onClearTime: () -> Unit,
) {
    var targetMenuExpanded by remember(draft.id) { mutableStateOf(false) }
    val targetDisplay = remember(draft.targetList, draft.membership, personalLists, sharedLists) {
        if (draft.membership != null) {
            val found = sharedLists.firstOrNull { it.id == draft.targetList }
            when {
                found == null -> "共享清单不可用" to true
                draft.membership.isEmpty() || found.membershipInstanceId != draft.membership ->
                    "共享 · ${found.title}（成员已变更）" to true
                else -> "共享 · ${found.title}" to false
            }
        } else if (draft.targetList != null) {
            val found = personalLists.firstOrNull { it.id == draft.targetList }
            if (found != null) found.value.title to false else "清单不可用" to true
        } else {
            "收集箱" to false
        }
    }
    val dateLabel = remember(draft.date) {
        if (draft.date.isEmpty()) {
            "设置日期"
        } else {
            TodoDateUtils.formatDueDisplay(draft.date)?.label ?: draft.date
        }
    }

    OutlinedCard(
        shape = RoundedCornerShape(12.dp),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                OutlinedTextField(
                    value = draft.title,
                    onValueChange = onTitleChange,
                    enabled = enabled,
                    placeholder = { Text("输入待办标题…") },
                    singleLine = false,
                    maxLines = 3,
                    modifier = Modifier.weight(1f),
                )
                IconButton(
                    onClick = onToggleImportant,
                    enabled = enabled,
                ) {
                    Icon(
                        painter = painterResource(if (draft.important) R.drawable.ic_star else R.drawable.ic_star_outline),
                        contentDescription = if (draft.important) "取消重要标记" else "标记为重要",
                        tint = if (draft.important) Color(0xFFF59E0B) else MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(20.dp),
                    )
                }
                IconButton(
                    onClick = onRemove,
                    enabled = enabled,
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_delete),
                        contentDescription = "移除",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            Box {
                FilterChip(
                    modifier = Modifier.testTag("smart_add.draft_target"),
                    selected = targetDisplay.second,
                    onClick = { targetMenuExpanded = true },
                    enabled = enabled,
                    label = {
                        Text(
                            text = "${targetDisplay.first} ▾",
                            color = if (targetDisplay.second) MaterialTheme.colorScheme.error else Color.Unspecified,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    },
                )
                DropdownMenu(
                    expanded = targetMenuExpanded,
                    onDismissRequest = { targetMenuExpanded = false },
                ) {
                    DropdownMenuItem(
                        text = { Text("收集箱") },
                        onClick = {
                            targetMenuExpanded = false
                            onTargetChange(null, null)
                        },
                    )
                    personalLists.forEach { list ->
                        DropdownMenuItem(
                            text = { Text(list.value.title) },
                            onClick = {
                                targetMenuExpanded = false
                                onTargetChange(list.id, null)
                            },
                        )
                    }
                    sharedLists.forEach { list ->
                        DropdownMenuItem(
                            text = { Text("共享 · ${list.title}") },
                            onClick = {
                                targetMenuExpanded = false
                                onTargetChange(list.id, list.membershipInstanceId)
                            },
                        )
                    }
                }
            }

            if (draft.inherited.isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    draft.inherited.forEach { tag ->
                        FilterChip(
                            selected = true,
                            onClick = { onRemoveInheritedTag(tag) },
                            enabled = enabled,
                            label = { Text("#$tag") },
                            trailingIcon = {
                                Icon(
                                    painter = painterResource(R.drawable.ic_close),
                                    contentDescription = "移除标签 $tag",
                                    modifier = Modifier.size(13.dp),
                                )
                            },
                        )
                    }
                }
            }

            if (draft.membership != null) {
                Text(
                    text = "成员可见 · 仅保存日期，不设提醒",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                FilterChip(
                    selected = draft.date.isNotEmpty(),
                    onClick = onPickDate,
                    enabled = enabled,
                    leadingIcon = {
                        Icon(
                            painter = painterResource(R.drawable.ic_calendar),
                            contentDescription = null,
                            modifier = Modifier.size(15.dp),
                        )
                    },
                    label = { Text(dateLabel) },
                    trailingIcon = if (draft.date.isNotEmpty()) {
                        {
                            IconButton(
                                onClick = onClearDate,
                                enabled = enabled,
                                modifier = Modifier.size(18.dp),
                            ) {
                                Icon(
                                    painter = painterResource(R.drawable.ic_close),
                                    contentDescription = "清除日期",
                                    modifier = Modifier.size(13.dp),
                                )
                            }
                        }
                    } else {
                        null
                    },
                )

                if (draft.membership == null) AssistChip(
                    onClick = onPickTime,
                    enabled = enabled,
                    leadingIcon = {
                        Icon(
                            painter = painterResource(R.drawable.ic_today),
                            contentDescription = null,
                            modifier = Modifier.size(15.dp),
                        )
                    },
                    label = {
                        Text(if (draft.time.isEmpty()) "添加提醒" else draft.time)
                    },
                    trailingIcon = if (draft.time.isNotEmpty()) {
                        {
                            IconButton(
                                onClick = onClearTime,
                                enabled = enabled,
                                modifier = Modifier.size(18.dp),
                            ) {
                                Icon(
                                    painter = painterResource(R.drawable.ic_close),
                                    contentDescription = "清除提醒",
                                    modifier = Modifier.size(13.dp),
                                )
                            }
                        }
                    } else {
                        null
                    },
                )
            }
        }
    }
}
