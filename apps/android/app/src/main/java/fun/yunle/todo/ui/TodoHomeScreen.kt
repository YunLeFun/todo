package `fun`.yunle.todo.ui

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.LruCache
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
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
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.State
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
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import `fun`.yunle.todo.BuildConfig
import `fun`.yunle.todo.GuestMigrationPrompt
import `fun`.yunle.todo.R
import `fun`.yunle.todo.auth.AuthSnapshot
import `fun`.yunle.todo.data.shared.SharedListsRepository
import `fun`.yunle.todo.data.shared.SharedListsUiState
import `fun`.yunle.todo.ui.shared.CreateSharedListDialog
import `fun`.yunle.todo.ui.shared.JoinSharedListDialog
import `fun`.yunle.todo.ui.shared.SharedHelpDialog
import `fun`.yunle.todo.ui.shared.SharedListPane
import `fun`.yunle.todo.auth.AuthStatus
import `fun`.yunle.todo.TaskDetailEntry
import `fun`.yunle.todo.auth.TodoAuthManager
import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.data.DueTone
import `fun`.yunle.todo.data.PlannedHorizon
import `fun`.yunle.todo.data.BackupImportOutcome
import `fun`.yunle.todo.data.shouldKeepRestoredSmartAddSheet
import `fun`.yunle.todo.data.GuestMigrationOutcome
import `fun`.yunle.todo.data.SyncUiState
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.TodoUiSnapshot
import `fun`.yunle.todo.data.sync.TodoAttachmentManager
import `fun`.yunle.todo.data.model.ListGroupPreferences
import `fun`.yunle.todo.data.model.MyDayDisplayMode
import `fun`.yunle.todo.data.model.OptionalPatch
import `fun`.yunle.todo.data.model.StartupViewOption
import `fun`.yunle.todo.data.model.StartupViewPreferences
import `fun`.yunle.todo.data.model.StartupViewResolver
import `fun`.yunle.todo.data.model.TodoTagHelper
import `fun`.yunle.todo.data.model.TodoEntitlementsSnapshot
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoListGroupRef
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.TodoSortMode
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.data.model.sortActiveTasks
import `fun`.yunle.todo.ui.theme.ImportantAmber
import `fun`.yunle.todo.widget.MyDayWidgetReceiver
import `fun`.yunle.todo.widget.QuickAddWidgetReceiver
import `fun`.yunle.todo.widget.TodoListWidgetReceiver
import `fun`.yunle.todo.widget.TodoWidgetUpdater
import `fun`.yunle.todo.widget.WidgetPinFeedback
import `fun`.yunle.todo.widget.WidgetPinLaunchResult
import `fun`.yunle.todo.widget.WidgetPinTone
import `fun`.yunle.todo.widget.buildUnsupportedPinFeedback
import `fun`.yunle.todo.widget.getBoundWidgetIds
import `fun`.yunle.todo.widget.launchSystemPinWidgetRequest
import `fun`.yunle.todo.widget.monitorPinWidgetOutcome
import `fun`.yunle.todo.widget.openWidgetPermissionSettings
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.UUID

sealed interface TodoFilter {
    data object Today : TodoFilter
    data object Important : TodoFilter
    data object Planned : TodoFilter
    data object Inbox : TodoFilter
    data object All : TodoFilter
    data class CustomList(val listId: String) : TodoFilter
    data class SharedList(val listId: String) : TodoFilter
}

internal data class TaskDetailDismissResult(
    val nextDetailEntry: TaskDetailEntry?,
    val nextPendingWidgetReturnEntry: TaskDetailEntry?,
    val nextPendingWidgetReturnAtMs: Long? = null,
)

internal fun resolveTaskDetailDismiss(
    currentDetailEntry: TaskDetailEntry?,
    currentPendingWidgetReturnEntry: TaskDetailEntry?,
    activeEntry: TaskDetailEntry,
    isSameSession: Boolean,
    mode: TaskDetailDismissMode,
    onReturnToWidget: () -> Boolean,
    currentPendingWidgetReturnAtMs: Long? = null,
    nowMs: Long = 0L,
    dedupWindowMs: Long = 1500L,
): TaskDetailDismissResult {
    if (currentDetailEntry != activeEntry || !isSameSession) {
        return TaskDetailDismissResult(
            nextDetailEntry = currentDetailEntry,
            nextPendingWidgetReturnEntry = currentPendingWidgetReturnEntry,
            nextPendingWidgetReturnAtMs = currentPendingWidgetReturnAtMs,
        )
    }
    return when (mode) {
        TaskDetailDismissMode.STAY_IN_APP -> TaskDetailDismissResult(
            nextDetailEntry = null,
            nextPendingWidgetReturnEntry = null,
            nextPendingWidgetReturnAtMs = null,
        )
        TaskDetailDismissMode.RETURN_TO_SOURCE -> {
            if (activeEntry.fromWidget && currentPendingWidgetReturnEntry == activeEntry) {
                val stalled = currentPendingWidgetReturnAtMs != null && nowMs - currentPendingWidgetReturnAtMs >= dedupWindowMs
                if (stalled) {
                    TaskDetailDismissResult(
                        nextDetailEntry = null,
                        nextPendingWidgetReturnEntry = null,
                        nextPendingWidgetReturnAtMs = null,
                    )
                } else {
                    TaskDetailDismissResult(
                        nextDetailEntry = activeEntry,
                        nextPendingWidgetReturnEntry = activeEntry,
                        nextPendingWidgetReturnAtMs = currentPendingWidgetReturnAtMs ?: nowMs,
                    )
                }
            } else {
                if (activeEntry.fromWidget) {
                    onReturnToWidget().let {}
                }
                TaskDetailDismissResult(
                    nextDetailEntry = null,
                    nextPendingWidgetReturnEntry = null,
                    nextPendingWidgetReturnAtMs = null,
                )
            }
        }
        TaskDetailDismissMode.RETURN_TO_SOURCE_IMMEDIATE -> {
            if (!activeEntry.fromWidget) {
                TaskDetailDismissResult(
                    nextDetailEntry = null,
                    nextPendingWidgetReturnEntry = null,
                    nextPendingWidgetReturnAtMs = null,
                )
            } else if (currentPendingWidgetReturnEntry == activeEntry) {
                val stalled = currentPendingWidgetReturnAtMs != null && nowMs - currentPendingWidgetReturnAtMs >= dedupWindowMs
                if (stalled) {
                    TaskDetailDismissResult(
                        nextDetailEntry = null,
                        nextPendingWidgetReturnEntry = null,
                        nextPendingWidgetReturnAtMs = null,
                    )
                } else {
                    TaskDetailDismissResult(
                        nextDetailEntry = activeEntry,
                        nextPendingWidgetReturnEntry = activeEntry,
                        nextPendingWidgetReturnAtMs = currentPendingWidgetReturnAtMs ?: nowMs,
                    )
                }
            } else if (onReturnToWidget()) {
                // Keep the sheet visible until ON_STOP so moveTaskToBack(true) transitions
                // directly back to the launcher without flashing the underlying list.
                TaskDetailDismissResult(
                    nextDetailEntry = activeEntry,
                    nextPendingWidgetReturnEntry = activeEntry,
                    nextPendingWidgetReturnAtMs = nowMs,
                )
            } else {
                TaskDetailDismissResult(
                    nextDetailEntry = null,
                    nextPendingWidgetReturnEntry = null,
                    nextPendingWidgetReturnAtMs = null,
                )
            }
        }
    }
}

internal fun clearPendingWidgetReturn(
    currentDetailEntry: TaskDetailEntry?,
    pendingWidgetReturnEntry: TaskDetailEntry?,
): TaskDetailDismissResult {
    if (pendingWidgetReturnEntry == null) {
        return TaskDetailDismissResult(
            nextDetailEntry = currentDetailEntry,
            nextPendingWidgetReturnEntry = null,
        )
    }
    return TaskDetailDismissResult(
        nextDetailEntry = if (currentDetailEntry == pendingWidgetReturnEntry) null else currentDetailEntry,
        nextPendingWidgetReturnEntry = null,
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TodoHomeScreen(
    repository: TodoRepository,
    snapshotState: State<TodoUiSnapshot>,
    authManager: TodoAuthManager,
    sharedListsRepository: SharedListsRepository? = null,
    attachmentManager: TodoAttachmentManager? = null,
    updateManager: `fun`.yunle.todo.update.AppUpdateController? = null,
    pendingGuestMigrationPrompt: StateFlow<GuestMigrationPrompt?>? = null,
    initialTask: TaskDetailEntry? = null,
    onConsumedInitialTask: () -> Unit = {},
    onReturnToWidget: () -> Boolean = { false },
    initialFilterKey: String? = null,
    onConsumedInitialFilter: () -> Unit = {},
    initialSharedInviteInput: String? = null,
    onConsumedInitialSharedInvite: () -> Unit = {},
    onStartLogin: (switchAccount: Boolean) -> Unit = {},
    onConfirmGuestMigration: () -> GuestMigrationOutcome? = { null },
    onDismissGuestMigration: () -> Unit = {},
    onSyncNow: () -> Unit = {},
    onSignOut: () -> Unit = {},
) {
    val snapshot by snapshotState
    val syncState by repository.syncState.collectAsState()
    val authSnapshot by authManager.snapshot.collectAsState()
    val guestMigrationPromptState = remember(pendingGuestMigrationPrompt) {
        pendingGuestMigrationPrompt ?: MutableStateFlow(null)
    }
    val guestMigrationPrompt by guestMigrationPromptState.collectAsState()
    val sharedState by (sharedListsRepository?.state?.collectAsState() ?: remember { mutableStateOf(SharedListsUiState()) })
    val entitlements by repository.entitlements.collectAsState()
    val isLoadingEntitlements by repository.isLoadingEntitlements.collectAsState()
    val haptic = LocalHapticFeedback.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val snackbarHostState = remember { SnackbarHostState() }

    val startupPrefs = remember(context) {
        StartupViewPreferences(
            context.getSharedPreferences(StartupViewPreferences.PREFS_NAME, Context.MODE_PRIVATE),
        )
    }
    var startupViewOption by remember { mutableStateOf(startupPrefs.getOption()) }
    var myDayDisplayMode by remember { mutableStateOf(startupPrefs.getMyDayDisplayMode()) }
    var actionMenuTaskId by remember { mutableStateOf<String?>(null) }
    var pendingClearOverdueTaskIds by remember { mutableStateOf<List<String>?>(null) }
    val initialStartup = remember {
        StartupViewResolver.resolve(
            option = startupPrefs.getOption(),
            lastViewKey = startupPrefs.getLastViewKey(snapshot.activeUid),
            validListIds = snapshot.lists.map { it.id }.toSet(),
            isAuthenticated = authSnapshot.status == AuthStatus.AUTHENTICATED,
        )
    }
    var filterKey by rememberSaveable { mutableStateOf(initialStartup.filterKey) }
    val activeFilter = remember(filterKey, snapshot.lists, sharedState.lists) {
        when {
            filterKey == "today" -> TodoFilter.Today
            filterKey == "important" -> TodoFilter.Important
            filterKey == "planned" -> TodoFilter.Planned
            filterKey == "inbox" -> TodoFilter.Inbox
            filterKey == "all" -> TodoFilter.All
            filterKey.startsWith("list:") -> {
                val id = filterKey.removePrefix("list:")
                if (snapshot.lists.any { it.id == id }) TodoFilter.CustomList(id) else TodoFilter.All
            }
            filterKey.startsWith("shared:") -> {
                val id = filterKey.removePrefix("shared:")
                TodoFilter.SharedList(id)
            }
            else -> TodoFilter.Today
        }
    }

    var isShowingListsOverview by rememberSaveable { mutableStateOf(initialStartup.showListsOverview) }
    var pendingStartupSharedListId by rememberSaveable {
        mutableStateOf(
            if (initialFilterKey.isNullOrBlank() && initialTask == null) {
                initialStartup.pendingSharedListId
            } else {
                null
            },
        )
    }
    var lastAppliedPartitionUid by rememberSaveable { mutableStateOf(snapshot.activeUid) }
    var isSearchOpen by rememberSaveable { mutableStateOf(false) }
    var searchQuery by rememberSaveable { mutableStateOf("") }
    var sortModeKey by rememberSaveable { mutableStateOf(TodoSortMode.DEFAULT.key) }
    val sortMode = remember(sortModeKey) { TodoSortMode.fromKey(sortModeKey) }

    var showCompleted by rememberSaveable { mutableStateOf(false) }
    var tagFilter by remember { mutableStateOf<TodoTagHelper.TagFilter>(TodoTagHelper.TagFilter.All) }
    val selectedTag = tagFilter.selectedTagString
    val viewModePrefs = remember(context) {
        context.getSharedPreferences("yunle_todo_view_modes", Context.MODE_PRIVATE)
    }
    val viewModeStorageKey = "personal:$filterKey"
    var viewMode by remember(viewModeStorageKey) {
        mutableStateOf(TodoTagHelper.TaskViewMode.fromWire(viewModePrefs.getString(viewModeStorageKey, null)))
    }
    var detailEntry by rememberSaveable { mutableStateOf<TaskDetailEntry?>(null) }
    var pendingWidgetReturnEntry by rememberSaveable { mutableStateOf<TaskDetailEntry?>(null) }
    var pendingWidgetReturnAtMs by rememberSaveable { mutableStateOf<Long?>(null) }
    fun openTaskDetail(entry: TaskDetailEntry) {
        pendingWidgetReturnEntry = null
        pendingWidgetReturnAtMs = null
        detailEntry = entry
    }
    fun switchFilter(key: String) {
        if (key != filterKey) {
            detailEntry = null
            pendingWidgetReturnEntry = null
            pendingWidgetReturnAtMs = null
            filterKey = key
        }
    }
    var showCreateListDialog by rememberSaveable { mutableStateOf(false) }
    var managingListId by rememberSaveable { mutableStateOf<String?>(null) }
    var pendingDeleteListId by rememberSaveable { mutableStateOf<String?>(null) }
    var pendingDeleteOriginUid by rememberSaveable { mutableStateOf<String?>(null) }
    var showSyncSheet by rememberSaveable { mutableStateOf(false) }
    var showMyDaySuggestions by rememberSaveable { mutableStateOf(false) }
    var isMultiSelectMode by rememberSaveable { mutableStateOf(false) }
    var selectedTaskIds by remember { mutableStateOf(emptySet<String>()) }
    var addExistingTargetListId by rememberSaveable { mutableStateOf<String?>(null) }
    var showBatchMoveSheet by rememberSaveable { mutableStateOf(false) }
    var showBatchDeleteConfirm by rememberSaveable { mutableStateOf(false) }
    var isBatchActionBusy by remember { mutableStateOf(false) }
    var showSmartAddSheet by rememberSaveable { mutableStateOf(false) }
    var smartAddInitialText by rememberSaveable { mutableStateOf("") }
    var smartAddOwnerUid by rememberSaveable { mutableStateOf<String?>(null) }
    var smartAddOwnerSessionId by rememberSaveable { mutableStateOf<String?>(null) }
    var smartPreset by rememberSaveable { mutableStateOf<String?>(null) }
    var smartAddOnSavedClear by remember { mutableStateOf<(() -> Unit)?>(null) }

    fun clearSmartAddState() {
        showSmartAddSheet = false
        smartAddInitialText = ""
        smartAddOwnerUid = null
        smartAddOwnerSessionId = null
        smartPreset = null
        smartAddOnSavedClear = null
    }

    fun openSmartAdd(initialText: String = "", onClearInput: (() -> Unit)? = null, preset: String? = selectedTag) {
        smartPreset = preset
        smartAddOwnerUid = authSnapshot.uid
        smartAddOwnerSessionId = authSnapshot.sessionId
        smartAddInitialText = initialText
        smartAddOnSavedClear = onClearInput
        showSmartAddSheet = true
    }

    LaunchedEffect(
        showSmartAddSheet,
        smartAddOwnerUid,
        smartAddOwnerSessionId,
        authSnapshot.status,
        authSnapshot.uid,
        authSnapshot.sessionId,
        snapshot.activeUid,
    ) {
        if (showSmartAddSheet && !shouldKeepRestoredSmartAddSheet(
                ownerUid = smartAddOwnerUid,
                ownerSessionId = smartAddOwnerSessionId,
                authStatus = authSnapshot.status,
                currentUid = authSnapshot.uid,
                currentSessionId = authSnapshot.sessionId,
                activeUid = snapshot.activeUid,
            )
        ) {
            clearSmartAddState()
        }
    }
    var createSharedSeq by remember { mutableStateOf(0L) }
    var createSharedRequest by remember { mutableStateOf<AndroidCreateSharedRequest?>(null) }
    var quickCopyBannerListId by remember { mutableStateOf<String?>(null) }
    var showJoinSharedDialog by rememberSaveable { mutableStateOf(false) }
    var showSharedHelpDialog by rememberSaveable { mutableStateOf(false) }
    var joinSharedInitialInput by rememberSaveable { mutableStateOf("") }

    fun openCreateSharedList(sourceListId: String? = null) {
        val uid = authSnapshot.uid
        if (authSnapshot.status != AuthStatus.AUTHENTICATED || uid.isNullOrBlank() || snapshot.activeUid != uid) {
            showSyncSheet = true
            return
        }
        createSharedSeq += 1
        createSharedRequest = AndroidCreateSharedRequest(
            requestId = createSharedSeq,
            sourceListId = sourceListId,
            origin = if (sourceListId != null) "quick_copy" else "new",
            uid = uid,
            sessionId = authSnapshot.sessionId,
        )
    }

    LaunchedEffect(authSnapshot.status, authSnapshot.uid, authSnapshot.sessionId, snapshot.activeUid) {
        val activeReq = createSharedRequest
        if (
            authSnapshot.status != AuthStatus.AUTHENTICATED ||
            (activeReq != null && (activeReq.uid != authSnapshot.uid || activeReq.sessionId != authSnapshot.sessionId || snapshot.activeUid != activeReq.uid))
        ) {
            createSharedRequest = null
            quickCopyBannerListId = null
        }
    }

    LaunchedEffect(filterKey) {
        val activeShared = if (filterKey.startsWith("shared:")) filterKey.removePrefix("shared:") else null
        if (quickCopyBannerListId != null && quickCopyBannerListId != activeShared) {
            quickCopyBannerListId = null
        }
    }

    LaunchedEffect(initialSharedInviteInput) {
        val raw = initialSharedInviteInput ?: return@LaunchedEffect
        pendingStartupSharedListId = null
        joinSharedInitialInput = raw
        showJoinSharedDialog = true
        onConsumedInitialSharedInvite()
    }

    LaunchedEffect(
        pendingStartupSharedListId,
        sharedState.lists,
        sharedState.isLoadingInventory,
        sharedState.hasLoadedInventory,
        authSnapshot.status,
    ) {
        val targetId = pendingStartupSharedListId ?: return@LaunchedEffect
        if (authSnapshot.status != AuthStatus.AUTHENTICATED) {
            pendingStartupSharedListId = null
            return@LaunchedEffect
        }
        if (sharedState.lists.any { it.id == targetId }) {
            pendingStartupSharedListId = null
            switchFilter("shared:$targetId")
            isShowingListsOverview = false
        } else if (sharedState.hasLoadedInventory && !sharedState.isLoadingInventory) {
            pendingStartupSharedListId = null
        }
    }

    LaunchedEffect(snapshot.activeUid) {
        if (snapshot.activeUid != lastAppliedPartitionUid) {
            lastAppliedPartitionUid = snapshot.activeUid
            val resolved = StartupViewResolver.resolve(
                option = startupPrefs.getOption(),
                lastViewKey = startupPrefs.getLastViewKey(snapshot.activeUid),
                validListIds = snapshot.lists.map { it.id }.toSet(),
                isAuthenticated = authSnapshot.status == AuthStatus.AUTHENTICATED,
            )
            detailEntry = null
            pendingWidgetReturnEntry = null
            pendingWidgetReturnAtMs = null
            pendingDeleteListId = null
            pendingDeleteOriginUid = null
            managingListId = null
            addExistingTargetListId = null
            isMultiSelectMode = false
            selectedTaskIds = emptySet()
            showBatchMoveSheet = false
            showBatchDeleteConfirm = false
            filterKey = resolved.filterKey
            isShowingListsOverview = resolved.showListsOverview
            pendingStartupSharedListId = resolved.pendingSharedListId
        }
    }

    LaunchedEffect(sharedState.lists, sharedState.isLoadingInventory, authSnapshot.status, filterKey) {
        if (filterKey.startsWith("shared:")) {
            val activeSharedId = filterKey.removePrefix("shared:")
            val missing = !sharedState.isLoadingInventory && sharedState.lists.none { it.id == activeSharedId }
            if (authSnapshot.status != `fun`.yunle.todo.auth.AuthStatus.AUTHENTICATED || missing) {
                switchFilter("today")
                isShowingListsOverview = true
            }
        }
    }

    LaunchedEffect(sharedState.removedListNotice) {
        val notice = sharedState.removedListNotice ?: return@LaunchedEffect
        snackbarHostState.showSnackbar(notice)
        sharedListsRepository?.clearRemovedListNotice()
    }

    val lifecycleOwner = LocalLifecycleOwner.current
    var today by remember { mutableStateOf(LocalDate.now()) }
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> {
                    val nowDate = LocalDate.now()
                    if (nowDate != today) {
                        today = nowDate
                    }
                    if (pendingWidgetReturnEntry != null) {
                        val cleared = clearPendingWidgetReturn(detailEntry, pendingWidgetReturnEntry)
                        detailEntry = cleared.nextDetailEntry
                        pendingWidgetReturnEntry = cleared.nextPendingWidgetReturnEntry
                        pendingWidgetReturnAtMs = cleared.nextPendingWidgetReturnAtMs
                    }
                }
                Lifecycle.Event.ON_START,
                Lifecycle.Event.ON_STOP,
                -> {
                    if (pendingWidgetReturnEntry != null) {
                        val cleared = clearPendingWidgetReturn(detailEntry, pendingWidgetReturnEntry)
                        detailEntry = cleared.nextDetailEntry
                        pendingWidgetReturnEntry = cleared.nextPendingWidgetReturnEntry
                        pendingWidgetReturnAtMs = cleared.nextPendingWidgetReturnAtMs
                    }
                }
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    LaunchedEffect(pendingWidgetReturnEntry) {
        val pending = pendingWidgetReturnEntry ?: return@LaunchedEffect
        // Conservative recovery net if Android accepts moveTaskToBack(true) and aborts without ON_STOP.
        delay(2500L)
        if (pendingWidgetReturnEntry == pending &&
            lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
        ) {
            val cleared = clearPendingWidgetReturn(detailEntry, pendingWidgetReturnEntry)
            detailEntry = cleared.nextDetailEntry
            pendingWidgetReturnEntry = cleared.nextPendingWidgetReturnEntry
            pendingWidgetReturnAtMs = cleared.nextPendingWidgetReturnAtMs
        }
    }

    LaunchedEffect(initialTask, initialFilterKey) {
        if (!initialFilterKey.isNullOrBlank()) {
            pendingStartupSharedListId = null
            pendingWidgetReturnEntry = null
            pendingWidgetReturnAtMs = null
            detailEntry = null
            switchFilter(initialFilterKey)
            isShowingListsOverview = false
            isSearchOpen = false
            searchQuery = ""
            onConsumedInitialFilter()
        }
        if (initialTask != null) {
            pendingStartupSharedListId = null
            if (initialFilterKey.isNullOrBlank()) {
                switchFilter("all")
            }
            openTaskDetail(initialTask)
            isShowingListsOverview = false
            onConsumedInitialTask()
        }
    }

    LaunchedEffect(filterKey, snapshot.activeUid) {
        tagFilter = TodoTagHelper.TagFilter.All
        isMultiSelectMode = false
        selectedTaskIds = emptySet()
        showBatchMoveSheet = false
        showBatchDeleteConfirm = false
        addExistingTargetListId = null
    }

    val todayKey = TodoDateUtils.todayKey(today)
    val todaySubtitle = remember(today) { TodoDateUtils.formatHeaderDate(today) }
    val trimmedQuery = searchQuery.trim()
    val isSearching = trimmedQuery.isNotEmpty()
    val availableTags = remember(snapshot.tasks) {
        TodoTagHelper.availableTags(snapshot.tasks)
    }

    val activeCustomList = remember(activeFilter, snapshot.lists) {
        (activeFilter as? TodoFilter.CustomList)?.let { filter ->
            snapshot.lists.firstOrNull { it.id == filter.listId }
        }
    }

    val baseFilteredTasks = remember(snapshot.tasks, snapshot.lists, activeFilter, today, trimmedQuery, myDayDisplayMode) {
        if (trimmedQuery.isNotEmpty()) {
            snapshot.tasks.filter { task ->
                matchesSearch(task, snapshot.listTitleById(task.value.listId), trimmedQuery)
            }
        } else {
            snapshot.tasks.filter { task ->
                when (activeFilter) {
                    TodoFilter.Today -> task.value.matchesMyDayMode(myDayDisplayMode, today)
                    TodoFilter.Important -> task.value.isImportant
                    TodoFilter.Planned -> !task.value.dueDateKey.isNullOrBlank()
                    TodoFilter.Inbox -> task.value.listId.isNullOrBlank()
                    TodoFilter.All -> true
                    is TodoFilter.CustomList -> task.value.listId == activeFilter.listId
                    is TodoFilter.SharedList -> false
                }
            }
        }
    }

    val currentViewTags = remember(baseFilteredTasks) {
        TodoTagHelper.tagCountsFromLists(baseFilteredTasks.map { it.value.tags })
    }

    val uncategorizedCount = remember(baseFilteredTasks) {
        baseFilteredTasks.count { !it.value.isCompleted && TodoTagHelper.readTaskTags(it.value.tags).isEmpty() }
    }

    val filteredTasks = remember(baseFilteredTasks, tagFilter) {
        when (val currentTagFilter = tagFilter) {
            TodoTagHelper.TagFilter.All -> baseFilteredTasks
            TodoTagHelper.TagFilter.Uncategorized -> baseFilteredTasks.filter {
                TodoTagHelper.readTaskTags(it.value.tags).isEmpty()
            }
            is TodoTagHelper.TagFilter.Tag -> {
                val tagKey = TodoTagHelper.tagKey(currentTagFilter.tag).takeIf { it.isNotEmpty() }
                if (tagKey == null) {
                    baseFilteredTasks
                } else {
                    baseFilteredTasks.filter { task ->
                        TodoTagHelper.readTaskTags(task.value.tags).any {
                            TodoTagHelper.tagKey(it) == tagKey
                        }
                    }
                }
            }
        }
    }

    val activeTasks = remember(filteredTasks, sortMode, today, myDayDisplayMode) {
        sortActiveTasks(
            tasks = filteredTasks.filter { !it.value.isCompleted },
            sortMode = sortMode,
            today = today,
            myDayDisplayMode = myDayDisplayMode,
        )
    }

    val completedTasks = remember(filteredTasks) {
        filteredTasks
            .filter { it.value.isCompleted }
            .sortedByDescending { it.updatedAt }
    }

    val visibleSelectableTaskIds = remember(activeTasks, completedTasks, showCompleted) {
        buildList {
            activeTasks.forEach { add(it.id) }
            if (showCompleted) {
                completedTasks.forEach { add(it.id) }
            }
        }
    }

    LaunchedEffect(visibleSelectableTaskIds, isMultiSelectMode) {
        if (isMultiSelectMode) {
            val allowed = visibleSelectableTaskIds.toSet()
            val pruned = selectedTaskIds.intersect(allowed)
            if (pruned != selectedTaskIds) {
                selectedTaskIds = pruned
            }
        }
    }

    fun exitMultiSelect() {
        isMultiSelectMode = false
        selectedTaskIds = emptySet()
        showBatchMoveSheet = false
        showBatchDeleteConfirm = false
    }

    fun toggleTaskSelection(taskId: String) {
        selectedTaskIds = if (taskId in selectedTaskIds) {
            selectedTaskIds - taskId
        } else {
            selectedTaskIds + taskId
        }
    }

    fun showBatchFeedback(message: String) {
        scope.launch {
            snackbarHostState.currentSnackbarData?.dismiss()
            snackbarHostState.showSnackbar(message = message, duration = SnackbarDuration.Short)
        }
    }

    val plannedSections = remember(activeTasks, activeFilter, isSearching, sortMode, today) {
        if (activeFilter is TodoFilter.Planned && !isSearching && sortMode != TodoSortMode.IMPORTANCE) {
            val grouped = activeTasks.groupBy { task ->
                TodoDateUtils.bucketForDueDate(task.value.dueDateKey, today) ?: PlannedHorizon.LATER
            }
            PlannedHorizon.entries.mapNotNull { horizon ->
                val list = grouped[horizon].orEmpty()
                if (list.isEmpty()) null else horizon to list
            }
        } else {
            emptyList()
        }
    }

    val existingGroups = remember(snapshot.lists, snapshot.groupPreferences) {
        ListGroupPreferences.buildBuckets(snapshot.lists, snapshot.groupPreferences).map { it.group }
    }

    val headerTitle = when {
        isSearching -> "搜索待办"
        activeFilter is TodoFilter.Today -> "我的一天"
        activeFilter is TodoFilter.Important -> "重要"
        activeFilter is TodoFilter.Planned -> "计划中"
        activeFilter is TodoFilter.Inbox -> "收集箱"
        activeFilter is TodoFilter.All -> "全部待办"
        activeFilter is TodoFilter.CustomList -> activeCustomList?.value?.title ?: "清单"
        else -> "待办"
    }

    val headerSubtitle = when {
        isSearching -> "搜索结果 (${activeTasks.size + completedTasks.size})"
        activeFilter is TodoFilter.Today -> todaySubtitle
        activeFilter is TodoFilter.CustomList -> activeCustomList?.value?.groupName
        else -> null
    }

    fun selectFilter(nextKey: String) {
        pendingStartupSharedListId = null
        switchFilter(nextKey)
        isSearchOpen = false
        searchQuery = ""
        isShowingListsOverview = false
        startupPrefs.setLastViewKey(snapshot.activeUid, nextKey)
    }

    fun navigateBackToOverview() {
        pendingStartupSharedListId = null
        isSearchOpen = false
        searchQuery = ""
        isShowingListsOverview = true
        startupPrefs.setLastViewKey(snapshot.activeUid, "overview")
    }

    fun handleToggleComplete(task: TodoTaskItem) {
        val wasCompleted = task.value.isCompleted
        val originatingUid = repository.snapshot.value.activeUid
        haptic.performHapticFeedback(
            if (wasCompleted) HapticFeedbackType.TextHandleMove else HapticFeedbackType.LongPress,
        )
        val completionResult = repository.toggleTaskCompletedWithResult(task.id, today = today)
        if (completionResult != null && !wasCompleted) {
            val shortTitle = if (task.value.title.length > 18) {
                task.value.title.take(18) + "…"
            } else {
                task.value.title
            }
            val message = if (completionResult.spawnedSuccessor != null) {
                "已完成「$shortTitle」· 已生成下一期"
            } else {
                "已完成「$shortTitle」"
            }
            scope.launch {
                snackbarHostState.currentSnackbarData?.dismiss()
                val result = snackbarHostState.showSnackbar(
                    message = message,
                    actionLabel = "撤销",
                    duration = SnackbarDuration.Short,
                )
                if (result == SnackbarResult.ActionPerformed) {
                    repository.undoTaskCompletion(
                        taskId = task.id,
                        previousStatus = completionResult.previousStatus,
                        spawnedSuccessorId = completionResult.spawnedSuccessor?.id,
                        expectedUid = originatingUid,
                    )
                }
            }
        }
    }

    fun handleToggleImportant(task: TodoTaskItem) {
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        repository.toggleTaskImportant(task.id)
    }

    fun updateMyDayDisplayMode(next: MyDayDisplayMode) {
        myDayDisplayMode = next
        startupPrefs.setMyDayDisplayMode(next)
        scope.launch {
            TodoWidgetUpdater.updateAll(context)
        }
    }

    fun handleMoveTaskToList(task: TodoTaskItem, targetListId: String?) {
        val previousListId = task.value.listId
        if (previousListId == targetListId) return
        val originatingUid = repository.snapshot.value.activeUid
        val updated = repository.updateTask(
            taskId = task.id,
            listId = OptionalPatch.Set(targetListId),
        )
        if (updated != null) {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            val targetName = targetListId?.let { repository.snapshot.value.listTitleById(it) } ?: "收集箱"
            scope.launch {
                snackbarHostState.currentSnackbarData?.dismiss()
                val res = snackbarHostState.showSnackbar(
                    message = "已将「${task.value.title}」移至「$targetName」",
                    actionLabel = "撤销",
                    duration = SnackbarDuration.Short,
                )
                if (res == SnackbarResult.ActionPerformed && repository.snapshot.value.activeUid == originatingUid) {
                    repository.updateTask(
                        taskId = task.id,
                        listId = OptionalPatch.Set(previousListId),
                    )
                }
            }
        }
    }

    fun handleSetTaskDueDate(task: TodoTaskItem, nextDueDateKey: String?) {
        val previousDueDateKey = task.value.dueDateKey
        if (previousDueDateKey == nextDueDateKey) return
        val originatingUid = repository.snapshot.value.activeUid
        val updated = repository.updateTask(
            taskId = task.id,
            dueDateKey = OptionalPatch.Set(nextDueDateKey),
        )
        if (updated != null) {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            if (nextDueDateKey == null) {
                scope.launch {
                    snackbarHostState.currentSnackbarData?.dismiss()
                    val res = snackbarHostState.showSnackbar(
                        message = "已清除「${task.value.title}」的截止日期",
                        actionLabel = "撤销",
                        duration = SnackbarDuration.Short,
                    )
                    if (res == SnackbarResult.ActionPerformed && repository.snapshot.value.activeUid == originatingUid) {
                        repository.updateTask(
                            taskId = task.id,
                            dueDateKey = OptionalPatch.Set(previousDueDateKey),
                        )
                    }
                }
            }
        }
    }

    fun executeBatchOverdueDueDate(taskIds: List<String>, nextDueDateKey: String?) {
        if (taskIds.isEmpty()) return
        val originatingUid = repository.snapshot.value.activeUid
        val changed = repository.batchUpdateOverdueDueDate(
            taskIds = taskIds,
            dueDateKey = nextDueDateKey,
            today = today,
        )
        if (changed.isEmpty()) return
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        val msg = if (nextDueDateKey == null) {
            "已清除 ${changed.size} 项已逾期任务的截止日期"
        } else {
            "已将 ${changed.size} 项已逾期任务顺延到今天"
        }
        scope.launch {
            snackbarHostState.currentSnackbarData?.dismiss()
            val res = snackbarHostState.showSnackbar(
                message = msg,
                actionLabel = "撤销",
                duration = SnackbarDuration.Short,
            )
            if (res == SnackbarResult.ActionPerformed) {
                repository.restoreTaskDueDates(changed, expectedUid = originatingUid)
            }
        }
    }

    fun requestClearOverdueDueDates(taskIds: List<String>) {
        if (taskIds.isEmpty()) return
        if (taskIds.size == 1) {
            executeBatchOverdueDueDate(taskIds, null)
            return
        }
        pendingClearOverdueTaskIds = taskIds
    }

    BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
        val isExpanded = maxWidth >= 600.dp

        BackHandler(enabled = isMultiSelectMode || (!isExpanded && !isShowingListsOverview)) {
            if (isMultiSelectMode) {
                exitMultiSelect()
            } else if (isSearchOpen) {
                isSearchOpen = false
                searchQuery = ""
            } else {
                navigateBackToOverview()
            }
        }

        if (isExpanded) {
            Row(modifier = Modifier.fillMaxSize()) {
                Box(
                    modifier = Modifier
                        .width(300.dp)
                        .fillMaxHeight(),
                ) {
                    ListsOverviewPane(
                        lists = snapshot.lists,
                        tasks = snapshot.tasks,
                        activeFilter = activeFilter,
                        today = today,
                        myDayDisplayMode = myDayDisplayMode,
                        authSnapshot = authSnapshot,
                        syncState = syncState,
                        activeUid = snapshot.activeUid,
                        pendingMutationCount = snapshot.pendingMutationCount,
                        deferredTaskErrors = snapshot.deferredTaskErrors,
                        isSidebarMode = true,
                        onSelectFilter = ::selectFilter,
                        onCreateList = { showCreateListDialog = true },
                        onManageList = { listId -> managingListId = listId },
                        onRenameGroup = { groupId, newName ->
                            repository.renameListGroup(groupId, newName)
                        },
                        onUngroup = { groupId ->
                            repository.ungroupLists(groupId)
                        },
                        groupPreferences = snapshot.groupPreferences,
                        onToggleGroupCollapsed = { groupId ->
                            repository.toggleListGroupCollapsed(groupId)
                        },
                        onMoveGroup = { groupId, delta ->
                            repository.moveListGroup(groupId, delta)
                        },
                        onReorderGroups = { orderedIds ->
                            repository.reorderListGroups(orderedIds)
                        },
                        onOpenSyncSheet = { showSyncSheet = true },
                        onToggleTaskComplete = ::handleToggleComplete,
                        onToggleTaskImportant = ::handleToggleImportant,
                        onClickTask = { taskId -> openTaskDetail(TaskDetailEntry(taskId)) },
                        onLongClickTask = { task ->
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            actionMenuTaskId = task.id
                        },
                        sharedLists = sharedState.lists,
                        isLoadingSharedLists = sharedState.isLoadingInventory,
                        onOpenCreateSharedList = { openCreateSharedList() },
                        onOpenJoinSharedList = {
                            joinSharedInitialInput = ""
                            showJoinSharedDialog = true
                        },
                        onOpenSharedHelp = { showSharedHelpDialog = true },
                    )
                }
                VerticalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight(),
                ) {
                    if (activeFilter is TodoFilter.SharedList && sharedListsRepository != null) {
                        SharedListPane(
                            onSmart = { text, tag, clear -> openSmartAdd(text, clear, tag) },
                            listId = activeFilter.listId,
                            sharedState = sharedState,
                            repository = sharedListsRepository,
                            snackbarHostState = snackbarHostState,
                            showBackArrow = false,
                            onNavigateBack = ::navigateBackToOverview,
                            onOpenSharedHelp = { showSharedHelpDialog = true },
                            showQuickCopyInviteBanner = quickCopyBannerListId == activeFilter.listId,
                            onDismissQuickCopyInviteBanner = {
                                if (quickCopyBannerListId == activeFilter.listId) {
                                    quickCopyBannerListId = null
                                }
                            },
                        )
                    } else {
                        TaskListPane(
                        snackbarHostState = snackbarHostState,
                        activeFilter = activeFilter,
                        headerTitle = headerTitle,
                        headerSubtitle = headerSubtitle,
                        showBackArrow = false,
                        isSearching = isSearching,
                        isSearchOpen = isSearchOpen,
                        searchQuery = searchQuery,
                        sortMode = sortMode,
                        availableTags = currentViewTags,
                        allWorkspaceTags = availableTags,
                        uncategorizedCount = uncategorizedCount,
                        tagFilter = tagFilter,
                        onChangeTagFilter = { tagFilter = it },
                        viewMode = viewMode,
                        onChangeViewMode = { next ->
                            viewMode = next
                            viewModePrefs.edit().putString(viewModeStorageKey, next.wireValue).apply()
                        },
                        showCompleted = showCompleted,
                        reauthRequired = authSnapshot.status == AuthStatus.REAUTH_REQUIRED,
                        today = today,
                        myDayDisplayMode = myDayDisplayMode,
                        onChangeMyDayDisplayMode = ::updateMyDayDisplayMode,
                        activeTasks = activeTasks,
                        completedTasks = completedTasks,
                        plannedSections = plannedSections,
                        deferredTaskErrors = snapshot.deferredTaskErrors,
                        listTitleForTask = { task -> snapshot.listTitleById(task.value.listId) },
                        onNavigateBack = ::navigateBackToOverview,
                        onToggleSearch = {
                            if (isSearchOpen) {
                                isSearchOpen = false
                                searchQuery = ""
                            } else {
                                isSearchOpen = true
                            }
                        },
                        onSearchQueryChange = { searchQuery = it },
                        onSortModeChange = { sortModeKey = it.key },
                        onManageActiveList = { listId -> managingListId = listId },
                        onOpenAddExisting = { listId -> addExistingTargetListId = listId },
                        isMultiSelectMode = isMultiSelectMode,
                        selectedTaskIds = selectedTaskIds,
                        visibleSelectableTaskIds = visibleSelectableTaskIds,
                        onEnterMultiSelect = { preselectedId ->
                            isMultiSelectMode = true
                            selectedTaskIds = preselectedId?.let { setOf(it) } ?: emptySet()
                        },
                        onExitMultiSelect = ::exitMultiSelect,
                        onToggleSelectTask = ::toggleTaskSelection,
                        onToggleSelectAll = {
                            val allSet = visibleSelectableTaskIds.toSet()
                            selectedTaskIds = if (allSet.isNotEmpty() && selectedTaskIds.containsAll(allSet)) {
                                emptySet()
                            } else {
                                allSet
                            }
                        },
                        onBatchToggleCompleted = {
                            if (!isBatchActionBusy && selectedTaskIds.isNotEmpty()) {
                                val ids = selectedTaskIds.toList()
                                val originUid = snapshot.activeUid
                                val targets = snapshot.tasks.filter { it.id in selectedTaskIds }
                                if (targets.isNotEmpty()) {
                                    val markCompleted = targets.any { !it.value.isCompleted }
                                    isBatchActionBusy = true
                                    scope.launch {
                                        val count = withContext(Dispatchers.IO) {
                                            repository.batchSetTasksCompleted(ids, markCompleted, today, expectedUid = originUid)
                                        }
                                        isBatchActionBusy = false
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        exitMultiSelect()
                                        if (count > 0 && repository.snapshot.value.activeUid == originUid) {
                                            showBatchFeedback(if (markCompleted) "已标记完成 $count 条待办" else "已将 $count 条待办标为未完成")
                                        }
                                    }
                                }
                            }
                        },
                        onOpenBatchMove = { showBatchMoveSheet = true },
                        onBatchToggleMyDay = {
                            if (!isBatchActionBusy && selectedTaskIds.isNotEmpty()) {
                                val ids = selectedTaskIds.toList()
                                val originUid = snapshot.activeUid
                                val targets = snapshot.tasks.filter { it.id in selectedTaskIds }
                                if (targets.isNotEmpty()) {
                                    val addToMyDay = targets.any { !it.value.isInMyDay(today) }
                                    isBatchActionBusy = true
                                    scope.launch {
                                        val count = withContext(Dispatchers.IO) {
                                            repository.batchSetTasksMyDay(ids, addToMyDay, today, expectedUid = originUid)
                                        }
                                        isBatchActionBusy = false
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        exitMultiSelect()
                                        if (count > 0 && repository.snapshot.value.activeUid == originUid) {
                                            showBatchFeedback(if (addToMyDay) "已将 $count 条待办加入「我的一天」" else "已将 $count 条待办移出「我的一天」")
                                        }
                                    }
                                }
                            }
                        },
                        onBatchToggleImportant = {
                            if (!isBatchActionBusy && selectedTaskIds.isNotEmpty()) {
                                val ids = selectedTaskIds.toList()
                                val originUid = snapshot.activeUid
                                val targets = snapshot.tasks.filter { it.id in selectedTaskIds }
                                if (targets.isNotEmpty()) {
                                    val markImportant = targets.any { !it.value.isImportant }
                                    isBatchActionBusy = true
                                    scope.launch {
                                        val count = withContext(Dispatchers.IO) {
                                            repository.batchSetTasksImportant(ids, markImportant, expectedUid = originUid)
                                        }
                                        isBatchActionBusy = false
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        exitMultiSelect()
                                        if (count > 0 && repository.snapshot.value.activeUid == originUid) {
                                            showBatchFeedback(if (markImportant) "已将 $count 条待办标为重要" else "已取消 $count 条待办的重要标记")
                                        }
                                    }
                                }
                            }
                        },
                        onRequestBatchDelete = {
                            if (selectedTaskIds.isNotEmpty()) showBatchDeleteConfirm = true
                        },
                        onOpenSyncSheet = { showSyncSheet = true },
                        onOpenMyDaySuggestions = { showMyDaySuggestions = true },
                        onToggleShowCompleted = { showCompleted = !showCompleted },
                        onToggleComplete = ::handleToggleComplete,
                        onToggleImportant = ::handleToggleImportant,
                        onDeleteTask = { task ->
                            repository.deleteTask(task.id)
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        },
                        onClickTask = { taskId -> openTaskDetail(TaskDetailEntry(taskId)) },
                        onLongClickTask = { task ->
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            actionMenuTaskId = task.id
                        },
                        onBatchRescheduleOverdueToToday = { ids ->
                            executeBatchOverdueDueDate(ids, todayKey)
                        },
                        onRequestBatchClearOverdue = ::requestClearOverdueDueDates,
                        onReorderTasks = { fromIndex, toIndex ->
                            if (tagFilter == TodoTagHelper.TagFilter.All && viewMode == TodoTagHelper.TaskViewMode.FLAT && !isSearching) {
                                repository.reorderTasks(activeTasks, fromIndex, toIndex)
                            }
                        },
                        onCreateTask = { title, inMyDay, dueToday, important, tags ->
                            val listId = (activeFilter as? TodoFilter.CustomList)?.listId
                            val activeTag = if (tags.isNotEmpty()) tags else selectedTag?.let { TodoTagHelper.readTaskTags(listOf(it)) }.orEmpty()
                            repository.createTask(
                                title = title,
                                listId = listId,
                                important = important,
                                dueDateKey = if (dueToday) todayKey else null,
                                myDayDate = if (inMyDay) todayKey else null,
                                tags = activeTag,
                            )
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        },
                        onOpenSmartAdd = { initialText, onClearInput, tag ->
                            openSmartAdd(initialText, onClearInput, tag)
                        },
                    )
                    }
                }
            }
        } else {
            AnimatedContent(
                targetState = isShowingListsOverview,
                label = "todo_nav",
                transitionSpec = {
                    if (targetState) {
                        (slideInHorizontally(animationSpec = tween(180)) { -it / 4 } + fadeIn(tween(180)))
                            .togetherWith(
                                slideOutHorizontally(animationSpec = tween(150)) { it / 3 } + fadeOut(tween(150)),
                            )
                    } else {
                        (slideInHorizontally(animationSpec = tween(180)) { it / 3 } + fadeIn(tween(180)))
                            .togetherWith(
                                slideOutHorizontally(animationSpec = tween(150)) { -it / 4 } + fadeOut(tween(150)),
                            )
                    }
                },
            ) { showingOverview ->
                if (showingOverview) {
                    ListsOverviewPane(
                        lists = snapshot.lists,
                        tasks = snapshot.tasks,
                        activeFilter = activeFilter,
                        today = today,
                        myDayDisplayMode = myDayDisplayMode,
                        authSnapshot = authSnapshot,
                        syncState = syncState,
                        activeUid = snapshot.activeUid,
                        pendingMutationCount = snapshot.pendingMutationCount,
                        deferredTaskErrors = snapshot.deferredTaskErrors,
                        isSidebarMode = false,
                        onSelectFilter = ::selectFilter,
                        onCreateList = { showCreateListDialog = true },
                        onManageList = { listId -> managingListId = listId },
                        onRenameGroup = { groupId, newName ->
                            repository.renameListGroup(groupId, newName)
                        },
                        onUngroup = { groupId ->
                            repository.ungroupLists(groupId)
                        },
                        groupPreferences = snapshot.groupPreferences,
                        onToggleGroupCollapsed = { groupId ->
                            repository.toggleListGroupCollapsed(groupId)
                        },
                        onMoveGroup = { groupId, delta ->
                            repository.moveListGroup(groupId, delta)
                        },
                        onReorderGroups = { orderedIds ->
                            repository.reorderListGroups(orderedIds)
                        },
                        onOpenSyncSheet = { showSyncSheet = true },
                        onToggleTaskComplete = ::handleToggleComplete,
                        onToggleTaskImportant = ::handleToggleImportant,
                        onClickTask = { taskId -> openTaskDetail(TaskDetailEntry(taskId)) },
                        onLongClickTask = { task ->
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            actionMenuTaskId = task.id
                        },
                        sharedLists = sharedState.lists,
                        isLoadingSharedLists = sharedState.isLoadingInventory,
                        onOpenCreateSharedList = { openCreateSharedList() },
                        onOpenJoinSharedList = {
                            joinSharedInitialInput = ""
                            showJoinSharedDialog = true
                        },
                        onOpenSharedHelp = { showSharedHelpDialog = true },
                    )
                } else if (activeFilter is TodoFilter.SharedList && sharedListsRepository != null) {
                    SharedListPane(
                            onSmart = { text, tag, clear -> openSmartAdd(text, clear, tag) },
                        listId = activeFilter.listId,
                        sharedState = sharedState,
                        repository = sharedListsRepository,
                        snackbarHostState = snackbarHostState,
                        showBackArrow = true,
                        onNavigateBack = ::navigateBackToOverview,
                        onOpenSharedHelp = { showSharedHelpDialog = true },
                        showQuickCopyInviteBanner = quickCopyBannerListId == activeFilter.listId,
                        onDismissQuickCopyInviteBanner = {
                            if (quickCopyBannerListId == activeFilter.listId) {
                                quickCopyBannerListId = null
                            }
                        },
                    )
                } else {
                    TaskListPane(
                        snackbarHostState = snackbarHostState,
                        activeFilter = activeFilter,
                        headerTitle = headerTitle,
                        headerSubtitle = headerSubtitle,
                        showBackArrow = true,
                        isSearching = isSearching,
                        isSearchOpen = isSearchOpen,
                        searchQuery = searchQuery,
                        sortMode = sortMode,
                        availableTags = currentViewTags,
                        allWorkspaceTags = availableTags,
                        uncategorizedCount = uncategorizedCount,
                        tagFilter = tagFilter,
                        onChangeTagFilter = { tagFilter = it },
                        viewMode = viewMode,
                        onChangeViewMode = { next ->
                            viewMode = next
                            viewModePrefs.edit().putString(viewModeStorageKey, next.wireValue).apply()
                        },
                        showCompleted = showCompleted,
                        reauthRequired = authSnapshot.status == AuthStatus.REAUTH_REQUIRED,
                        today = today,
                        myDayDisplayMode = myDayDisplayMode,
                        onChangeMyDayDisplayMode = ::updateMyDayDisplayMode,
                        activeTasks = activeTasks,
                        completedTasks = completedTasks,
                        plannedSections = plannedSections,
                        deferredTaskErrors = snapshot.deferredTaskErrors,
                        listTitleForTask = { task -> snapshot.listTitleById(task.value.listId) },
                        onNavigateBack = ::navigateBackToOverview,
                        onToggleSearch = {
                            if (isSearchOpen) {
                                isSearchOpen = false
                                searchQuery = ""
                            } else {
                                isSearchOpen = true
                            }
                        },
                        onSearchQueryChange = { searchQuery = it },
                        onSortModeChange = { sortModeKey = it.key },
                        onManageActiveList = { listId -> managingListId = listId },
                        onOpenAddExisting = { listId -> addExistingTargetListId = listId },
                        isMultiSelectMode = isMultiSelectMode,
                        selectedTaskIds = selectedTaskIds,
                        visibleSelectableTaskIds = visibleSelectableTaskIds,
                        onEnterMultiSelect = { preselectedId ->
                            isMultiSelectMode = true
                            selectedTaskIds = preselectedId?.let { setOf(it) } ?: emptySet()
                        },
                        onExitMultiSelect = ::exitMultiSelect,
                        onToggleSelectTask = ::toggleTaskSelection,
                        onToggleSelectAll = {
                            val allSet = visibleSelectableTaskIds.toSet()
                            selectedTaskIds = if (allSet.isNotEmpty() && selectedTaskIds.containsAll(allSet)) {
                                emptySet()
                            } else {
                                allSet
                            }
                        },
                        onBatchToggleCompleted = {
                            if (!isBatchActionBusy && selectedTaskIds.isNotEmpty()) {
                                val ids = selectedTaskIds.toList()
                                val originUid = snapshot.activeUid
                                val targets = snapshot.tasks.filter { it.id in selectedTaskIds }
                                if (targets.isNotEmpty()) {
                                    val markCompleted = targets.any { !it.value.isCompleted }
                                    isBatchActionBusy = true
                                    scope.launch {
                                        val count = withContext(Dispatchers.IO) {
                                            repository.batchSetTasksCompleted(ids, markCompleted, today, expectedUid = originUid)
                                        }
                                        isBatchActionBusy = false
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        exitMultiSelect()
                                        if (count > 0 && repository.snapshot.value.activeUid == originUid) {
                                            showBatchFeedback(if (markCompleted) "已标记完成 $count 条待办" else "已将 $count 条待办标为未完成")
                                        }
                                    }
                                }
                            }
                        },
                        onOpenBatchMove = { showBatchMoveSheet = true },
                        onBatchToggleMyDay = {
                            if (!isBatchActionBusy && selectedTaskIds.isNotEmpty()) {
                                val ids = selectedTaskIds.toList()
                                val originUid = snapshot.activeUid
                                val targets = snapshot.tasks.filter { it.id in selectedTaskIds }
                                if (targets.isNotEmpty()) {
                                    val addToMyDay = targets.any { !it.value.isInMyDay(today) }
                                    isBatchActionBusy = true
                                    scope.launch {
                                        val count = withContext(Dispatchers.IO) {
                                            repository.batchSetTasksMyDay(ids, addToMyDay, today, expectedUid = originUid)
                                        }
                                        isBatchActionBusy = false
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        exitMultiSelect()
                                        if (count > 0 && repository.snapshot.value.activeUid == originUid) {
                                            showBatchFeedback(if (addToMyDay) "已将 $count 条待办加入「我的一天」" else "已将 $count 条待办移出「我的一天」")
                                        }
                                    }
                                }
                            }
                        },
                        onBatchToggleImportant = {
                            if (!isBatchActionBusy && selectedTaskIds.isNotEmpty()) {
                                val ids = selectedTaskIds.toList()
                                val originUid = snapshot.activeUid
                                val targets = snapshot.tasks.filter { it.id in selectedTaskIds }
                                if (targets.isNotEmpty()) {
                                    val markImportant = targets.any { !it.value.isImportant }
                                    isBatchActionBusy = true
                                    scope.launch {
                                        val count = withContext(Dispatchers.IO) {
                                            repository.batchSetTasksImportant(ids, markImportant, expectedUid = originUid)
                                        }
                                        isBatchActionBusy = false
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        exitMultiSelect()
                                        if (count > 0 && repository.snapshot.value.activeUid == originUid) {
                                            showBatchFeedback(if (markImportant) "已将 $count 条待办标为重要" else "已取消 $count 条待办的重要标记")
                                        }
                                    }
                                }
                            }
                        },
                        onRequestBatchDelete = {
                            if (selectedTaskIds.isNotEmpty()) showBatchDeleteConfirm = true
                        },
                        onOpenSyncSheet = { showSyncSheet = true },
                        onOpenMyDaySuggestions = { showMyDaySuggestions = true },
                        onToggleShowCompleted = { showCompleted = !showCompleted },
                        onToggleComplete = ::handleToggleComplete,
                        onToggleImportant = ::handleToggleImportant,
                        onDeleteTask = { task ->
                            repository.deleteTask(task.id)
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        },
                        onClickTask = { taskId -> openTaskDetail(TaskDetailEntry(taskId)) },
                        onLongClickTask = { task ->
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            actionMenuTaskId = task.id
                        },
                        onBatchRescheduleOverdueToToday = { ids ->
                            executeBatchOverdueDueDate(ids, todayKey)
                        },
                        onRequestBatchClearOverdue = ::requestClearOverdueDueDates,
                        onReorderTasks = { fromIndex, toIndex ->
                            if (tagFilter == TodoTagHelper.TagFilter.All && viewMode == TodoTagHelper.TaskViewMode.FLAT && !isSearching) {
                                repository.reorderTasks(activeTasks, fromIndex, toIndex)
                            }
                        },
                        onCreateTask = { title, inMyDay, dueToday, important, tags ->
                            val listId = (activeFilter as? TodoFilter.CustomList)?.listId
                            val activeTag = if (tags.isNotEmpty()) tags else selectedTag?.let { TodoTagHelper.readTaskTags(listOf(it)) }.orEmpty()
                            repository.createTask(
                                title = title,
                                listId = listId,
                                important = important,
                                dueDateKey = if (dueToday) todayKey else null,
                                myDayDate = if (inMyDay) todayKey else null,
                                tags = activeTag,
                            )
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        },
                        onOpenSmartAdd = { initialText, onClearInput, tag ->
                            openSmartAdd(initialText, onClearInput, tag)
                        },
                    )
                }
            }
        }

        val entry = detailEntry
        val editingTask = entry?.let { target -> snapshot.tasks.firstOrNull { it.id == target.taskId } }
        if (entry != null && editingTask != null) {
            val sheetUid = snapshot.activeUid
            key(editingTask.id, sheetUid) {
                val activeAuthUid = authSnapshot.uid
                val activeAuthSessionId = authSnapshot.sessionId
                val canUploadAttachments = attachmentManager != null &&
                    authSnapshot.status == AuthStatus.AUTHENTICATED &&
                    !activeAuthUid.isNullOrBlank() &&
                    snapshot.activeUid == activeAuthUid
                TaskDetailSheet(
                task = editingTask,
                lists = snapshot.lists,
                availableTags = availableTags,
                returnToSourceOnBack = entry.fromWidget,
                onDismiss = { mode ->
                    val next = resolveTaskDetailDismiss(
                        currentDetailEntry = detailEntry,
                        currentPendingWidgetReturnEntry = pendingWidgetReturnEntry,
                        activeEntry = entry,
                        isSameSession = repository.activeUid == sheetUid,
                        mode = mode,
                        onReturnToWidget = onReturnToWidget,
                        currentPendingWidgetReturnAtMs = pendingWidgetReturnAtMs,
                        nowMs = android.os.SystemClock.elapsedRealtime(),
                    )
                    detailEntry = next.nextDetailEntry
                    pendingWidgetReturnEntry = next.nextPendingWidgetReturnEntry
                    pendingWidgetReturnAtMs = next.nextPendingWidgetReturnAtMs
                },
                onSave = { title, completed, important, listId, dueDateKey, reminderDateTime, isReminderOn, reminders, recurrence, myDayDate, tags, noteText, checklistItems, checklistChanges ->
                    if (repository.activeUid != sheetUid) {
                        "账号会话已切换，已取消保存"
                    } else {
                        val saved = repository.updateTask(
                            taskId = editingTask.id,
                            title = title,
                            completed = completed,
                            important = important,
                            listId = listId,
                            dueDateKey = dueDateKey,
                            reminderDateTime = reminderDateTime,
                            isReminderOn = isReminderOn,
                            reminders = reminders,
                            recurrence = recurrence,
                            myDayDate = myDayDate,
                            tags = tags,
                            noteText = noteText,
                            checklistItems = checklistItems,
                            checklistChanges = checklistChanges,
                        )
                        if (saved != null) {
                            null
                        } else {
                            "保存失败：待办内容超出 64 KB 限制或已被删除，请精简后重试"
                        }
                    }
                },
                onDelete = {
                    if (repository.activeUid == sheetUid) {
                        repository.deleteTask(editingTask.id)
                    }
                    detailEntry = null
                    pendingWidgetReturnEntry = null
                    pendingWidgetReturnAtMs = null
                },
                attachmentManager = attachmentManager,
                canUploadAttachments = canUploadAttachments,
                onUploadAttachment = if (canUploadAttachments && activeAuthUid != null) {
                    { bytes, filename ->
                        val capturedUid = activeAuthUid
                        val capturedSessionId = activeAuthSessionId
                        fun isSessionStillValid(): Boolean {
                            val currentAuth = authManager.snapshot.value
                            return currentAuth.status == AuthStatus.AUTHENTICATED &&
                                currentAuth.uid == capturedUid &&
                                currentAuth.sessionId == capturedSessionId &&
                                repository.snapshot.value.activeUid == capturedUid
                        }

                        if (!isSessionStillValid()) {
                            "账号会话已切换，已取消上传图片"
                        } else {
                            var currentTask = repository.snapshot.value.tasks.firstOrNull { it.id == editingTask.id }
                            if (currentTask == null) {
                                "待办已被删除，无法上传图片"
                            } else {
                                var preSyncError: String? = null
                                if (currentTask.version <= 0) {
                                    val syncResult = repository.syncNow()
                                    if (!isSessionStillValid()) {
                                        preSyncError = "账号会话已切换，已取消上传图片"
                                    } else if (syncResult.isFailure) {
                                        preSyncError = "请先同步待办后再上传图片：${syncResult.exceptionOrNull()?.message ?: "同步失败"}"
                                    } else {
                                        currentTask = repository.snapshot.value.tasks.firstOrNull { it.id == editingTask.id }
                                    }
                                }
                                if (preSyncError != null) {
                                    preSyncError
                                } else if (currentTask == null || currentTask.version <= 0) {
                                    "请先等待待办同步到云端后再上传图片"
                                } else {
                                    val record = attachmentManager.uploadImage(
                                        bytes = bytes,
                                        filename = filename,
                                        taskId = currentTask.id,
                                        expectedUid = capturedUid,
                                        expectedSessionId = capturedSessionId,
                                    )
                                    if (record != null) {
                                        if (isSessionStillValid() &&
                                            repository.applyAuthoritativeServerRecord(
                                                uid = capturedUid,
                                                record = record,
                                                expectedSessionId = capturedSessionId,
                                            )
                                        ) {
                                            repository.refreshEntitlements(force = true)
                                            null
                                        } else {
                                            "账号会话已切换，已取消应用附件变更"
                                        }
                                    } else {
                                        attachmentManager.uiState.value.lastError ?: "上传图片失败"
                                    }
                                }
                            }
                        }
                    }
                } else {
                    null
                },
                onDeleteAttachment = if (canUploadAttachments && activeAuthUid != null) {
                    { attachmentId ->
                        val capturedUid = activeAuthUid
                        val capturedSessionId = activeAuthSessionId
                        fun isSessionStillValid(): Boolean {
                            val currentAuth = authManager.snapshot.value
                            return currentAuth.status == AuthStatus.AUTHENTICATED &&
                                currentAuth.uid == capturedUid &&
                                currentAuth.sessionId == capturedSessionId &&
                                repository.snapshot.value.activeUid == capturedUid
                        }

                        if (!isSessionStillValid()) {
                            "账号会话已切换，已取消删除图片附件"
                        } else {
                            val record = attachmentManager.deleteAttachment(
                                taskId = editingTask.id,
                                attachmentId = attachmentId,
                                expectedUid = capturedUid,
                                expectedSessionId = capturedSessionId,
                            )
                            if (record != null) {
                                if (isSessionStillValid() &&
                                    repository.applyAuthoritativeServerRecord(
                                        uid = capturedUid,
                                        record = record,
                                        expectedSessionId = capturedSessionId,
                                    )
                                ) {
                                    repository.refreshEntitlements(force = true)
                                    null
                                } else {
                                    "账号会话已切换，已取消应用附件变更"
                                }
                            } else {
                                attachmentManager.uiState.value.lastError ?: "删除图片附件失败"
                            }
                        }
                    }
                } else {
                    null
                },
                )
            }
        }

        if (showMyDaySuggestions) {
            MyDaySuggestionsSheet(
                tasks = snapshot.tasks,
                lists = snapshot.lists,
                today = today,
                myDayDisplayMode = myDayDisplayMode,
                onDismiss = { showMyDaySuggestions = false },
                onAddToMyDay = { task ->
                    repository.addTaskToMyDay(task.id, today = today)
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                },
            )
        }

        val actionMenuTask = actionMenuTaskId?.let { id -> snapshot.tasks.firstOrNull { it.id == id } }
        if (actionMenuTask != null) {
            TaskActionsBottomSheet(
                task = actionMenuTask,
                lists = snapshot.lists,
                today = today,
                onDismiss = { actionMenuTaskId = null },
                onToggleComplete = {
                    actionMenuTaskId = null
                    handleToggleComplete(actionMenuTask)
                },
                onToggleImportant = {
                    actionMenuTaskId = null
                    handleToggleImportant(actionMenuTask)
                },
                onToggleMyDay = {
                    actionMenuTaskId = null
                    repository.toggleTaskMyDay(actionMenuTask.id, today = today)
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                },
                onSetDueDate = { dueKey ->
                    actionMenuTaskId = null
                    handleSetTaskDueDate(actionMenuTask, dueKey)
                },
                onMoveToList = { listId ->
                    actionMenuTaskId = null
                    handleMoveTaskToList(actionMenuTask, listId)
                },
                onDelete = {
                    val targetId = actionMenuTask.id
                    actionMenuTaskId = null
                    repository.deleteTask(targetId)
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                },
                onEnterMultiSelect = {
                    val targetId = actionMenuTask.id
                    actionMenuTaskId = null
                    isMultiSelectMode = true
                    selectedTaskIds = setOf(targetId)
                },
            )
        }

        if (showBatchMoveSheet) {
            BatchMoveToListSheet(
                selectedCount = selectedTaskIds.size,
                lists = snapshot.lists,
                onDismiss = { showBatchMoveSheet = false },
                onMoveToList = { targetListId ->
                    if (!isBatchActionBusy) {
                        val ids = selectedTaskIds.toList()
                        val originUid = snapshot.activeUid
                        showBatchMoveSheet = false
                        isBatchActionBusy = true
                        scope.launch {
                            val count = withContext(Dispatchers.IO) {
                                repository.batchMoveTasksToList(ids, targetListId, expectedUid = originUid)
                            }
                            isBatchActionBusy = false
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            exitMultiSelect()
                            if (count > 0 && repository.snapshot.value.activeUid == originUid) {
                                val destName = targetListId?.let { repository.snapshot.value.listTitleById(it) } ?: "收集箱"
                                showBatchFeedback("已将 $count 条待办移至「$destName」")
                            }
                        }
                    }
                },
            )
        }

        if (showBatchDeleteConfirm && selectedTaskIds.isNotEmpty()) {
            AlertDialog(
                onDismissRequest = { showBatchDeleteConfirm = false },
                title = { Text("删除选中的 ${selectedTaskIds.size} 条待办？") },
                text = { Text("删除后将同步到其他设备，无法恢复。") },
                confirmButton = {
                    TextButton(
                        enabled = !isBatchActionBusy,
                        onClick = {
                            if (!isBatchActionBusy) {
                                val ids = selectedTaskIds.toList()
                                val originUid = snapshot.activeUid
                                showBatchDeleteConfirm = false
                                isBatchActionBusy = true
                                scope.launch {
                                    val count = withContext(Dispatchers.IO) {
                                        repository.batchDeleteTasks(ids, expectedUid = originUid)
                                    }
                                    isBatchActionBusy = false
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    exitMultiSelect()
                                    if (count > 0 && repository.snapshot.value.activeUid == originUid) {
                                        showBatchFeedback("已删除 $count 条待办")
                                    }
                                }
                            }
                        },
                    ) {
                        Text("确认删除", color = MaterialTheme.colorScheme.error)
                    }
                },
                dismissButton = {
                    TextButton(onClick = { showBatchDeleteConfirm = false }) {
                        Text("取消")
                    }
                },
            )
        }

        val addExistingList = addExistingTargetListId?.let { targetId ->
            snapshot.lists.firstOrNull { it.id == targetId }
        }
        if (addExistingList != null) {
            AddExistingTasksSheet(
                targetList = addExistingList,
                tasks = snapshot.tasks,
                lists = snapshot.lists,
                today = today,
                onDismiss = { addExistingTargetListId = null },
                onConfirmMove = { ids ->
                    if (!isBatchActionBusy) {
                        val originUid = snapshot.activeUid
                        val targetListId = addExistingList.id
                        val targetListTitle = addExistingList.value.title
                        addExistingTargetListId = null
                        isBatchActionBusy = true
                        scope.launch {
                            val count = withContext(Dispatchers.IO) {
                                repository.batchMoveTasksToList(ids.toList(), targetListId, expectedUid = originUid)
                            }
                            isBatchActionBusy = false
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            if (count > 0 && repository.snapshot.value.activeUid == originUid) {
                                showBatchFeedback("已将 $count 条待办移入「$targetListTitle」")
                            }
                        }
                    }
                },
            )
        }

        val clearIds = pendingClearOverdueTaskIds
        if (clearIds != null) {
            AlertDialog(
                onDismissRequest = { pendingClearOverdueTaskIds = null },
                title = { Text("清除这 ${clearIds.size} 项已逾期任务的截止日期？") },
                text = { Text("清除后待办仍保留在原清单中，不会删除，也可撤销。") },
                confirmButton = {
                    TextButton(
                        onClick = {
                            pendingClearOverdueTaskIds = null
                            executeBatchOverdueDueDate(clearIds, null)
                        },
                    ) {
                        Text("确认清除")
                    }
                },
                dismissButton = {
                    TextButton(onClick = { pendingClearOverdueTaskIds = null }) {
                        Text("取消")
                    }
                },
            )
        }

        if (showCreateListDialog) {
            CreateListDialog(
                existingGroups = existingGroups,
                onDismiss = { showCreateListDialog = false },
                onCreate = { title, group ->
                    val created = repository.createList(title, group)
                    if (created != null) {
                        selectFilter("list:${created.id}")
                    }
                    showCreateListDialog = false
                },
            )
        }

        val managingList = managingListId?.let { id -> snapshot.lists.firstOrNull { it.id == id } }
        if (managingList != null) {
            ManageListDialog(
                list = managingList,
                existingGroups = existingGroups,
                authStatus = authSnapshot.status,
                showCopyToShared = sharedListsRepository != null,
                onDismiss = { managingListId = null },
                onCopyToShared = {
                    val targetId = managingList.id
                    managingListId = null
                    openCreateSharedList(sourceListId = targetId)
                },
                onSave = { titlePatch, groupPatch ->
                    val saved = repository.updateList(
                        listId = managingList.id,
                        title = titlePatch,
                        group = groupPatch,
                    )
                    if (saved != null) {
                        managingListId = null
                        null
                    } else {
                        "保存失败：清单内容超出限制或已被删除"
                    }
                },
                onDelete = {
                    val targetId = managingList.id
                    managingListId = null
                    pendingDeleteListId = targetId
                    pendingDeleteOriginUid = snapshot.activeUid
                },
            )
        }

        val pendingDeleteList = pendingDeleteListId?.let { id -> snapshot.lists.firstOrNull { it.id == id } }
        if (pendingDeleteList != null) {
            val memberCount = remember(snapshot.tasks, pendingDeleteList.id) {
                snapshot.tasks.count { it.value.listId == pendingDeleteList.id }
            }
            DeleteListConfirmDialog(
                listTitle = pendingDeleteList.value.title,
                taskCount = memberCount,
                onDismiss = {
                    pendingDeleteListId = null
                    pendingDeleteOriginUid = null
                },
                onConfirm = { deleteTasks ->
                    if (isBatchActionBusy) return@DeleteListConfirmDialog
                    val targetId = pendingDeleteList.id
                    val targetTitle = pendingDeleteList.value.title
                    val originUid = pendingDeleteOriginUid
                    val deletingActive = filterKey == "list:$targetId"
                    pendingDeleteListId = null
                    pendingDeleteOriginUid = null
                    if (originUid == null || originUid != snapshot.activeUid) return@DeleteListConfirmDialog
                    scope.launch {
                        isBatchActionBusy = true
                        val deleted = try {
                            withContext(Dispatchers.IO) {
                                repository.deleteList(targetId, deleteTasks = deleteTasks, expectedUid = originUid)
                            }
                        } finally {
                            isBatchActionBusy = false
                        }
                        if (deleted && repository.snapshot.value.activeUid == originUid) {
                            if (deletingActive) {
                                switchFilter("today")
                                isSearchOpen = false
                                searchQuery = ""
                                if (!isExpanded) {
                                    isShowingListsOverview = true
                                }
                            }
                            val msg = when {
                                memberCount > 0 && deleteTasks -> "已删除清单「$targetTitle」及其中 $memberCount 条待办"
                                memberCount > 0 -> "已删除清单「$targetTitle」，$memberCount 条待办已移至收集箱"
                                else -> "已删除清单「$targetTitle」"
                            }
                            showBatchFeedback(msg)
                        }
                    }
                },
            )
        }

        if (showSyncSheet) {
            val guestCount = remember(snapshot.activeUid, snapshot.tasks.size, snapshot.lists.size) {
                repository.localGuestMigratableCount()
            }
            SyncInfoSheet(
                authManager = authManager,
                authSnapshot = authSnapshot,
                updateManager = updateManager,
                syncState = syncState,
                activeUid = snapshot.activeUid,
                pendingCount = snapshot.pendingMutationCount,
                taskCount = snapshot.tasks.size,
                lastSyncedAt = snapshot.lastSyncedAt,
                localGuestTaskCount = guestCount,
                entitlements = entitlements,
                isLoadingEntitlements = isLoadingEntitlements,
                startupViewOption = startupViewOption,
                onSelectStartupView = { next ->
                    startupViewOption = next
                    startupPrefs.setOption(next)
                },
                myDayDisplayMode = myDayDisplayMode,
                onSelectMyDayDisplayMode = ::updateMyDayDisplayMode,
                onDismiss = { showSyncSheet = false },
                onLogin = { switchAccount ->
                    authManager.clearError()
                    onStartLogin(switchAccount)
                },
                onSyncNow = {
                    scope.launch { authManager.refreshProfileIfNeeded(force = true) }
                    onSyncNow()
                },
                onRefreshEntitlements = { force ->
                    if (force) {
                        scope.launch { authManager.refreshProfileIfNeeded(force = true) }
                    }
                    scope.launch { repository.refreshEntitlements(force = force) }
                },
                onMigrateLocal = {
                    val outcome = repository.migrateLocalGuestDataToActiveAccount()
                    onDismissGuestMigration()
                    if (outcome.totalMigrated > 0) {
                        onSyncNow()
                        val migratedSummary = formatGuestMigrationSummary(outcome.listsMigrated, outcome.tasksMigrated)
                        scope.launch {
                            snackbarHostState.showSnackbar("已合并 $migratedSummary 并开始同步")
                        }
                    }
                },
                onExportBackupJson = { expectedUid, expectedSessionId ->
                    repository.exportBackupJson(expectedUid, expectedSessionId)
                },
                onImportBackupJson = { rawJson, expectedUid, expectedSessionId ->
                    repository.importBackupJson(rawJson, expectedUid, expectedSessionId)
                },
                localCompletedCount = snapshot.tasks.count { it.value.isCompleted },
                onPreviewCompletedCleanup = { preset ->
                    repository.previewCompletedCleanup(preset)
                },
                onExecuteCompletedCleanup = { preset ->
                    repository.executeCompletedCleanup(preset)
                },
                onCheckLegacyMicrosoft = {
                    repository.fetchLegacyMicrosoftConnected()
                },
                onDisconnectLegacyMicrosoft = { expectedUid, expectedSessionId ->
                    repository.disconnectLegacyMicrosoft(expectedUid, expectedSessionId)
                },
                onSignOut = {
                    onSignOut()
                    showSyncSheet = false
                },
                onOpenSmartAdd = {
                    showSyncSheet = false
                    openSmartAdd()
                },
            )
        }

        if (showSmartAddSheet) {
            SmartAddSheet(
                repository = repository,
                authManager = authManager,
                initialText = smartAddInitialText,
                origin = activeFilter,
                preset = smartPreset,
                shared = sharedListsRepository,
                inventory = sharedState,
                expectedUid = smartAddOwnerUid,
                expectedSessionId = smartAddOwnerSessionId,
                onStartLogin = { onStartLogin(false) },
                onDismiss = {
                    clearSmartAddState()
                },
                onPartialSave = {
                    onSyncNow()
                },
                onSaved = { count ->
                    smartAddOnSavedClear?.invoke()
                    clearSmartAddState()
                    onSyncNow()
                    scope.launch {
                        snackbarHostState.showSnackbar("已添加 $count 条待办")
                    }
                },
            )
        }

        val activeCreateReq = createSharedRequest
        if (activeCreateReq != null && sharedListsRepository != null) {
            key(activeCreateReq.requestId) {
                CreateSharedListDialog(
                    sharedState = sharedState,
                    repository = sharedListsRepository,
                    personalLists = snapshot.lists,
                    personalTasks = snapshot.tasks,
                    initialSourceListId = activeCreateReq.sourceListId,
                    origin = activeCreateReq.origin,
                    expectedUid = activeCreateReq.uid,
                    expectedSessionId = activeCreateReq.sessionId,
                    onDismiss = { createSharedRequest = null },
                    onCreated = { createdListId, fromQuickCopy, isPartial ->
                        createSharedRequest = null
                        quickCopyBannerListId = if (!isPartial && fromQuickCopy) createdListId else null
                        selectFilter("shared:$createdListId")
                    },
                )
            }
        }

        if (showJoinSharedDialog && sharedListsRepository != null) {
            JoinSharedListDialog(
                repository = sharedListsRepository,
                initialInput = joinSharedInitialInput,
                onDismiss = { showJoinSharedDialog = false },
                onJoined = { joinedListId ->
                    showJoinSharedDialog = false
                    selectFilter("shared:$joinedListId")
                },
            )
        }

        if (showSharedHelpDialog) {
            SharedHelpDialog(
                isAuthenticated = authSnapshot.status == `fun`.yunle.todo.auth.AuthStatus.AUTHENTICATED,
                onDismiss = { showSharedHelpDialog = false },
                onOpenSignIn = { showSyncSheet = true },
                onOpenCreate = { openCreateSharedList() },
                onOpenJoin = {
                    joinSharedInitialInput = ""
                    showJoinSharedDialog = true
                },
            )
        }

        val activePrompt = guestMigrationPrompt
        if (
            activePrompt != null &&
            authSnapshot.status == AuthStatus.AUTHENTICATED &&
            authSnapshot.uid == activePrompt.uid &&
            authSnapshot.sessionId == activePrompt.sessionId
        ) {
            val summary = formatGuestMigrationSummary(activePrompt.listsCount, activePrompt.tasksCount)
            AlertDialog(
                onDismissRequest = onDismissGuestMigration,
                title = { Text("导入本机离线数据？") },
                text = {
                    Text("检测到本机离线模式中有 $summary（自动去重）。是否合并并同步到当前账号？选择暂不导入也会安全保留在本机，后续可随时在「设置」中导入。")
                },
                confirmButton = {
                    Button(
                        onClick = {
                            val outcome = onConfirmGuestMigration()
                            if (outcome != null && outcome.totalMigrated > 0) {
                                val migratedSummary = formatGuestMigrationSummary(outcome.listsMigrated, outcome.tasksMigrated)
                                scope.launch {
                                    snackbarHostState.showSnackbar("已合并 $migratedSummary 并开始同步")
                                }
                            }
                        },
                    ) {
                        Text("合并并同步")
                    }
                },
                dismissButton = {
                    TextButton(onClick = onDismissGuestMigration) {
                        Text("暂不导入")
                    }
                },
            )
        }

        `fun`.yunle.todo.update.AppUpdateDialogHost(
            controller = updateManager,
            suppressed = activePrompt != null,
        )
    }
}

private fun formatGuestMigrationSummary(listsCount: Int, tasksCount: Int): String = when {
    listsCount > 0 && tasksCount > 0 -> "${listsCount} 个清单和 ${tasksCount} 条待办"
    tasksCount > 0 -> "${tasksCount} 条待办"
    listsCount > 0 -> "${listsCount} 个清单"
    else -> "离线数据"
}

@Composable
private fun TaskListPane(
    snackbarHostState: SnackbarHostState,
    activeFilter: TodoFilter,
    headerTitle: String,
    headerSubtitle: String?,
    showBackArrow: Boolean,
    isSearching: Boolean,
    isSearchOpen: Boolean,
    searchQuery: String,
    sortMode: TodoSortMode,
    availableTags: List<Pair<String, Int>> = emptyList(),
    allWorkspaceTags: List<String> = emptyList(),
    uncategorizedCount: Int = 0,
    tagFilter: TodoTagHelper.TagFilter = TodoTagHelper.TagFilter.All,
    onChangeTagFilter: (TodoTagHelper.TagFilter) -> Unit = {},
    viewMode: TodoTagHelper.TaskViewMode = TodoTagHelper.TaskViewMode.FLAT,
    onChangeViewMode: (TodoTagHelper.TaskViewMode) -> Unit = {},
    showCompleted: Boolean,
    reauthRequired: Boolean,
    today: LocalDate,
    myDayDisplayMode: MyDayDisplayMode = MyDayDisplayMode.INCLUDE_OVERDUE,
    onChangeMyDayDisplayMode: (MyDayDisplayMode) -> Unit = {},
    activeTasks: List<TodoTaskItem>,
    completedTasks: List<TodoTaskItem>,
    plannedSections: List<Pair<PlannedHorizon, List<TodoTaskItem>>>,
    deferredTaskErrors: Map<String, String> = emptyMap(),
    listTitleForTask: (TodoTaskItem) -> String?,
    onNavigateBack: () -> Unit,
    onToggleSearch: () -> Unit,
    onSearchQueryChange: (String) -> Unit,
    onSortModeChange: (TodoSortMode) -> Unit,
    onManageActiveList: (String) -> Unit,
    onOpenAddExisting: (String) -> Unit = {},
    isMultiSelectMode: Boolean = false,
    selectedTaskIds: Set<String> = emptySet(),
    visibleSelectableTaskIds: List<String> = emptyList(),
    onEnterMultiSelect: (preselectedTaskId: String?) -> Unit = {},
    onExitMultiSelect: () -> Unit = {},
    onToggleSelectTask: (String) -> Unit = {},
    onToggleSelectAll: () -> Unit = {},
    onBatchToggleCompleted: () -> Unit = {},
    onOpenBatchMove: () -> Unit = {},
    onBatchToggleMyDay: () -> Unit = {},
    onBatchToggleImportant: () -> Unit = {},
    onRequestBatchDelete: () -> Unit = {},
    onOpenSyncSheet: () -> Unit,
    onOpenMyDaySuggestions: () -> Unit,
    onToggleShowCompleted: () -> Unit,
    onToggleComplete: (TodoTaskItem) -> Unit,
    onToggleImportant: (TodoTaskItem) -> Unit,
    onDeleteTask: (TodoTaskItem) -> Unit,
    onClickTask: (String) -> Unit,
    onLongClickTask: ((TodoTaskItem) -> Unit)? = null,
    onBatchRescheduleOverdueToToday: (List<String>) -> Unit = {},
    onRequestBatchClearOverdue: (List<String>) -> Unit = {},
    onReorderTasks: (fromIndex: Int, toIndex: Int) -> Unit = { _, _ -> },
    onCreateTask: (title: String, inMyDay: Boolean, dueToday: Boolean, important: Boolean, tags: List<String>) -> Unit,
    onOpenSmartAdd: (String, () -> Unit, String?) -> Unit = { _, _, _ -> },
) {
    val selectedTag = tagFilter.selectedTagString
    var showSortMenu by remember { mutableStateOf(false) }
    var showMyDayModeMenu by remember { mutableStateOf(false) }
    var showOverdueBatchMenu by remember { mutableStateOf(false) }
    var showTodayOverdueBatchMenu by remember { mutableStateOf(false) }
    var pendingDeleteTask by remember(activeFilter) { mutableStateOf<TodoTaskItem?>(null) }
    var activeGroupQuickAddId by remember(activeFilter) { mutableStateOf<String?>(null) }
    var groupQuickAddTitle by remember(activeFilter) { mutableStateOf("") }

    val allVisibleSelected = remember(visibleSelectableTaskIds, selectedTaskIds) {
        visibleSelectableTaskIds.isNotEmpty() && selectedTaskIds.containsAll(visibleSelectableTaskIds)
    }
    val selectedTaskObjects = remember(activeTasks, completedTasks, selectedTaskIds) {
        if (selectedTaskIds.isEmpty()) emptyList()
        else (activeTasks + completedTasks).filter { it.id in selectedTaskIds }
    }
    val batchWillComplete = remember(selectedTaskObjects) {
        selectedTaskObjects.any { !it.value.isCompleted }
    }
    val batchWillAddMyDay = remember(selectedTaskObjects, today) {
        selectedTaskObjects.any { !it.value.isInMyDay(today) }
    }
    val batchWillMarkImportant = remember(selectedTaskObjects) {
        selectedTaskObjects.any { !it.value.isImportant }
    }

    var quickAddDraftText by rememberSaveable { mutableStateOf("") }
    var quickAddInMyDay by remember(activeFilter) { mutableStateOf(activeFilter is TodoFilter.Today) }
    var quickAddDueToday by remember(activeFilter) { mutableStateOf(activeFilter is TodoFilter.Planned) }
    var quickAddImportant by remember(activeFilter) { mutableStateOf(activeFilter is TodoFilter.Important) }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        contentWindowInsets = WindowInsets(0, 0, 0, 0),
        snackbarHost = { SnackbarHost(hostState = snackbarHostState) },
        bottomBar = {
            if (isMultiSelectMode) {
                MultiSelectBatchActionBar(
                    selectedCount = selectedTaskIds.size,
                    willComplete = batchWillComplete,
                    willAddMyDay = batchWillAddMyDay,
                    willMarkImportant = batchWillMarkImportant,
                    onToggleComplete = onBatchToggleCompleted,
                    onMove = onOpenBatchMove,
                    onToggleMyDay = onBatchToggleMyDay,
                    onToggleImportant = onBatchToggleImportant,
                    onDelete = onRequestBatchDelete,
                )
            } else {
                DockedQuickAddBar(
                    activeFilter = activeFilter,
                    selectedTag = selectedTag,
                    availableTags = allWorkspaceTags,
                    draftText = quickAddDraftText,
                    onDraftTextChange = { quickAddDraftText = it },
                    inMyDay = quickAddInMyDay,
                    onInMyDayChange = { quickAddInMyDay = it },
                    dueToday = quickAddDueToday,
                    onDueTodayChange = { quickAddDueToday = it },
                    important = quickAddImportant,
                    onImportantChange = { quickAddImportant = it },
                    onSubmit = onCreateTask,
                    onOpenSmartAdd = { text, clear -> onOpenSmartAdd(text, clear, selectedTag) },
                )
            }
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .statusBarsPadding(),
        ) {
            if (isMultiSelectMode) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 8.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        IconButton(
                            onClick = onExitMultiSelect,
                            modifier = Modifier.testTag("android_multiselect_close"),
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.ic_close),
                                contentDescription = "退出多选",
                                tint = MaterialTheme.colorScheme.onBackground,
                                modifier = Modifier.size(22.dp),
                            )
                        }
                        Text(
                            text = if (selectedTaskIds.isEmpty()) "请选择待办" else "已选 ${selectedTaskIds.size} 项",
                            style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                            color = MaterialTheme.colorScheme.onBackground,
                        )
                    }
                    TextButton(
                        enabled = visibleSelectableTaskIds.isNotEmpty(),
                        onClick = onToggleSelectAll,
                        modifier = Modifier.testTag("android_multiselect_select_all"),
                    ) {
                        Text(if (allVisibleSelected) "取消全选" else "全选")
                    }
                }
            } else Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(
                        start = if (showBackArrow) 6.dp else 20.dp,
                        end = 8.dp,
                        top = 10.dp,
                        bottom = 10.dp,
                    ),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    modifier = Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (showBackArrow) {
                        IconButton(onClick = onNavigateBack) {
                            Icon(
                                painter = painterResource(R.drawable.ic_arrow_back),
                                contentDescription = "返回清单列表",
                                tint = MaterialTheme.colorScheme.onBackground,
                                modifier = Modifier.size(22.dp),
                            )
                        }
                    }

                    Column(modifier = Modifier.weight(1f)) {
                        Row(
                            verticalAlignment = Alignment.Bottom,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = headerTitle,
                                style = MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.Bold),
                                color = MaterialTheme.colorScheme.onBackground,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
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
                        if (!headerSubtitle.isNullOrBlank()) {
                            Text(
                                text = headerSubtitle,
                                style = MaterialTheme.typography.bodySmall,
                                color = if (isSearching) {
                                    MaterialTheme.colorScheme.primary
                                } else {
                                    MaterialTheme.colorScheme.onSurfaceVariant
                                },
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }

                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (activeFilter is TodoFilter.Today && !isSearching) {
                        TextButton(onClick = onOpenMyDaySuggestions) {
                            Text("建议")
                        }
                        Box {
                            IconButton(
                                onClick = { showMyDayModeMenu = true },
                                modifier = Modifier.testTag("android_myday_strategy_button"),
                            ) {
                                Icon(
                                    painter = painterResource(R.drawable.ic_sort),
                                    contentDescription = "切换我的一天展示规则",
                                    tint = if (myDayDisplayMode != MyDayDisplayMode.INCLUDE_OVERDUE) {
                                        MaterialTheme.colorScheme.primary
                                    } else {
                                        MaterialTheme.colorScheme.onSurfaceVariant
                                    },
                                    modifier = Modifier.size(20.dp),
                                )
                            }
                            DropdownMenu(
                                expanded = showMyDayModeMenu,
                                onDismissRequest = { showMyDayModeMenu = false },
                            ) {
                                MyDayDisplayMode.entries.forEach { mode ->
                                    val selected = mode == myDayDisplayMode
                                    DropdownMenuItem(
                                        text = {
                                            Column {
                                                Text(
                                                    text = if (selected) "✓ ${mode.label}" else mode.label,
                                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                                )
                                                Text(
                                                    text = mode.description,
                                                    style = MaterialTheme.typography.bodySmall,
                                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                )
                                            }
                                        },
                                        onClick = {
                                            showMyDayModeMenu = false
                                            onChangeMyDayDisplayMode(mode)
                                        },
                                    )
                                }
                            }
                        }
                    }
                    if (activeFilter !is TodoFilter.Planned) {
                        TextButton(onClick = {
                            onChangeViewMode(
                                if (viewMode == TodoTagHelper.TaskViewMode.BY_TAG) {
                                    TodoTagHelper.TaskViewMode.FLAT
                                } else {
                                    TodoTagHelper.TaskViewMode.BY_TAG
                                },
                            )
                        }) {
                            Text(if (viewMode == TodoTagHelper.TaskViewMode.BY_TAG) "平铺" else "分组")
                        }
                    }
                    if (reauthRequired) {
                        IconButton(onClick = onOpenSyncSheet) {
                            Icon(
                                painter = painterResource(R.drawable.ic_cloud),
                                contentDescription = "同步授权失效",
                                tint = MaterialTheme.colorScheme.error,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    }
                    IconButton(onClick = onToggleSearch) {
                        Icon(
                            painter = painterResource(if (isSearchOpen) R.drawable.ic_close else R.drawable.ic_search),
                            contentDescription = if (isSearchOpen) "关闭搜索" else "搜索待办",
                            tint = if (isSearchOpen || isSearching) {
                                MaterialTheme.colorScheme.primary
                            } else {
                                MaterialTheme.colorScheme.onSurfaceVariant
                            },
                            modifier = Modifier.size(20.dp),
                        )
                    }
                    if (!isMultiSelectMode) {
                        Box {
                            IconButton(onClick = { showSortMenu = true }) {
                                Icon(
                                    painter = painterResource(R.drawable.ic_sort),
                                    contentDescription = "排序方式",
                                    tint = if (sortMode != TodoSortMode.DEFAULT) {
                                        MaterialTheme.colorScheme.primary
                                    } else {
                                        MaterialTheme.colorScheme.onSurfaceVariant
                                    },
                                    modifier = Modifier.size(20.dp),
                                )
                            }
                            DropdownMenu(
                                expanded = showSortMenu,
                                onDismissRequest = { showSortMenu = false },
                            ) {
                                TodoSortMode.entries.forEach { mode ->
                                    DropdownMenuItem(
                                        text = {
                                            Text(
                                                text = mode.label,
                                                fontWeight = if (mode == sortMode) FontWeight.SemiBold else FontWeight.Normal,
                                                color = if (mode == sortMode) {
                                                    MaterialTheme.colorScheme.primary
                                                } else {
                                                    MaterialTheme.colorScheme.onSurface
                                                },
                                            )
                                        },
                                        trailingIcon = if (mode == sortMode) {
                                            {
                                                Icon(
                                                    painter = painterResource(R.drawable.ic_check),
                                                    contentDescription = null,
                                                    tint = MaterialTheme.colorScheme.primary,
                                                    modifier = Modifier.size(16.dp),
                                                )
                                            }
                                        } else {
                                            null
                                        },
                                        onClick = {
                                            onSortModeChange(mode)
                                            showSortMenu = false
                                        },
                                    )
                                }
                            }
                        }
                    }
                    if (activeTasks.isNotEmpty() || (showCompleted && completedTasks.isNotEmpty())) {
                        IconButton(
                            onClick = { onEnterMultiSelect(null) },
                            modifier = Modifier.testTag("android_multiselect_button"),
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.ic_checklist),
                                contentDescription = "多选待办",
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    }
                    if (!isSearching && activeFilter is TodoFilter.CustomList) {
                        IconButton(
                            onClick = { onOpenAddExisting(activeFilter.listId) },
                            modifier = Modifier.testTag("android_add_existing_tasks_button"),
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.ic_add),
                                contentDescription = "添加已有待办",
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                        IconButton(onClick = { onManageActiveList(activeFilter.listId) }) {
                            Icon(
                                painter = painterResource(R.drawable.ic_more_vert),
                                contentDescription = "管理清单",
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    }
                }
            }

            AnimatedVisibility(visible = isSearchOpen) {
                OutlinedTextField(
                    value = searchQuery,
                    onValueChange = onSearchQueryChange,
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
                            IconButton(onClick = { onSearchQueryChange("") }) {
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

            val selectedTagKey = selectedTag?.let { TodoTagHelper.tagKey(it) }?.takeIf { it.isNotEmpty() }
            if (availableTags.isNotEmpty() || tagFilter != TodoTagHelper.TagFilter.All) {
                val chipsToRender = remember(availableTags, selectedTag, selectedTagKey) {
                    if (
                        selectedTag != null &&
                        selectedTagKey != null &&
                        availableTags.none { TodoTagHelper.tagKey(it.first) == selectedTagKey }
                    ) {
                        listOf(selectedTag to 0) + availableTags
                    } else {
                        availableTags
                    }
                }
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp)
                        .padding(bottom = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    FilterChip(
                        selected = tagFilter == TodoTagHelper.TagFilter.All,
                        onClick = { onChangeTagFilter(TodoTagHelper.TagFilter.All) },
                        label = { Text("全部") },
                    )
                    if (uncategorizedCount > 0 || tagFilter == TodoTagHelper.TagFilter.Uncategorized) {
                        FilterChip(
                            selected = tagFilter == TodoTagHelper.TagFilter.Uncategorized,
                            onClick = {
                                onChangeTagFilter(
                                    if (tagFilter == TodoTagHelper.TagFilter.Uncategorized) {
                                        TodoTagHelper.TagFilter.All
                                    } else {
                                        TodoTagHelper.TagFilter.Uncategorized
                                    },
                                )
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
                                onChangeTagFilter(if (isSelected) TodoTagHelper.TagFilter.All else TodoTagHelper.TagFilter.Tag(tag))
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
                            text = when {
                                tagFilter == TodoTagHelper.TagFilter.Uncategorized -> "「未分类」下暂无待办"
                                selectedTag != null -> "标签「#$selectedTag」下暂无待办"
                                isSearching -> "没有匹配的待办"
                                activeFilter is TodoFilter.Today -> "我的一天还没有安排"
                                activeFilter is TodoFilter.Important -> "暂无标星的重要待办"
                                activeFilter is TodoFilter.Planned -> "暂无设置了截止日期的待办"
                                activeFilter is TodoFilter.Inbox -> "收集箱是空的"
                                else -> "清单是空的"
                            },
                            style = MaterialTheme.typography.titleMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Text(
                            text = when {
                                tagFilter != TodoTagHelper.TagFilter.All -> "点击下方清除筛选，或添加带该标签的待办"
                                isSearching -> "换个关键词试试，或清空搜索查看当前清单"
                                else -> "在下方输入框直接记一条，回车即存"
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.75f),
                        )
                        if (tagFilter != TodoTagHelper.TagFilter.All) {
                            TextButton(onClick = { onChangeTagFilter(TodoTagHelper.TagFilter.All) }) {
                                Text("清除标签筛选")
                            }
                        } else if (!isSearching && activeFilter is TodoFilter.CustomList) {
                            OutlinedButton(
                                onClick = { onOpenAddExisting(activeFilter.listId) },
                                modifier = Modifier
                                    .padding(top = 8.dp)
                                    .testTag("android_empty_add_existing_tasks_button"),
                            ) {
                                Text("添加已有待办")
                            }
                        }
                    }
                }
            } else {
                val groupedTagBuckets = remember(activeFilter, viewMode, activeTasks, tagFilter, searchQuery) {
                    if (activeFilter !is TodoFilter.Planned && viewMode == TodoTagHelper.TaskViewMode.BY_TAG) {
                        TodoTagHelper.groupTasksByTag(
                            items = activeTasks,
                            tagsForItem = { it.value.tags },
                            tagFilter = tagFilter,
                            searchQuery = searchQuery,
                        )
                    } else {
                        emptyList()
                    }
                }
                val todayOverdueTargets = remember(activeFilter, isSearching, myDayDisplayMode, activeTasks, today) {
                    if (activeFilter is TodoFilter.Today && !isSearching && myDayDisplayMode == MyDayDisplayMode.INCLUDE_OVERDUE) {
                        activeTasks.filter {
                            TodoDateUtils.bucketForDueDate(it.value.dueDateKey, today) == PlannedHorizon.OVERDUE
                        }
                    } else {
                        emptyList()
                    }
                }
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (todayOverdueTargets.isNotEmpty()) {
                        item(key = "today_overdue_banner") {
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.55f),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 12.dp, vertical = 6.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Text(
                                        text = "有 ${todayOverdueTargets.size} 项已逾期",
                                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                        color = MaterialTheme.colorScheme.error,
                                        modifier = Modifier.weight(1f),
                                    )
                                    Box {
                                        TextButton(
                                            onClick = { showTodayOverdueBatchMenu = true },
                                            modifier = Modifier.testTag("android_today_overdue_batch_button"),
                                        ) {
                                            Text("批量处理", color = MaterialTheme.colorScheme.error)
                                        }
                                        DropdownMenu(
                                            expanded = showTodayOverdueBatchMenu,
                                            onDismissRequest = { showTodayOverdueBatchMenu = false },
                                        ) {
                                            DropdownMenuItem(
                                                text = { Text("全部顺延到今天") },
                                                onClick = {
                                                    showTodayOverdueBatchMenu = false
                                                    onBatchRescheduleOverdueToToday(todayOverdueTargets.map { it.id })
                                                },
                                            )
                                            DropdownMenuItem(
                                                text = { Text("全部清除截止日期") },
                                                onClick = {
                                                    showTodayOverdueBatchMenu = false
                                                    onRequestBatchClearOverdue(todayOverdueTargets.map { it.id })
                                                },
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if (plannedSections.isNotEmpty()) {
                        plannedSections.forEach { (horizon, sectionTasks) ->
                            item(key = "planned_${horizon.key}") {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 4.dp, vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        text = horizon.label,
                                        style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                                        color = when (horizon) {
                                            PlannedHorizon.OVERDUE -> MaterialTheme.colorScheme.error
                                            PlannedHorizon.TODAY -> MaterialTheme.colorScheme.primary
                                            else -> MaterialTheme.colorScheme.onSurfaceVariant
                                        },
                                    )
                                    Text(
                                        text = "${sectionTasks.size}",
                                        style = MaterialTheme.typography.labelMedium,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                    Spacer(modifier = Modifier.weight(1f))
                                    if (horizon == PlannedHorizon.OVERDUE && sectionTasks.isNotEmpty()) {
                                        Box {
                                            TextButton(
                                                onClick = { showOverdueBatchMenu = true },
                                                modifier = Modifier.testTag("android_overdue_batch_button"),
                                            ) {
                                                Text("批量处理", color = MaterialTheme.colorScheme.error)
                                            }
                                            DropdownMenu(
                                                expanded = showOverdueBatchMenu,
                                                onDismissRequest = { showOverdueBatchMenu = false },
                                            ) {
                                                DropdownMenuItem(
                                                    text = { Text("全部顺延到今天") },
                                                    onClick = {
                                                        showOverdueBatchMenu = false
                                                        onBatchRescheduleOverdueToToday(sectionTasks.map { it.id })
                                                    },
                                                )
                                                DropdownMenuItem(
                                                    text = { Text("全部清除截止日期") },
                                                    onClick = {
                                                        showOverdueBatchMenu = false
                                                        onRequestBatchClearOverdue(sectionTasks.map { it.id })
                                                    },
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                            items(sectionTasks, key = { it.id }) { task ->
                                SwipeToDeleteContainer(
                                    enabled = !isMultiSelectMode,
                                    onRequestDelete = { pendingDeleteTask = task },
                                    modifier = Modifier.animateItem(),
                                ) {
                                    TaskRowCard(
                                        task = task,
                                        listTitle = listTitleForTask(task),
                                        today = today,
                                        deferredError = deferredTaskErrors[task.id],
                                        selectionMode = isMultiSelectMode,
                                        isSelected = task.id in selectedTaskIds,
                                        onToggleSelection = { onToggleSelectTask(task.id) },
                                        onToggleComplete = { onToggleComplete(task) },
                                        onToggleImportant = { onToggleImportant(task) },
                                        onClickTag = { tag ->
                                            val same = selectedTag != null &&
                                                TodoTagHelper.tagKey(selectedTag) == TodoTagHelper.tagKey(tag)
                                            onChangeTagFilter(if (same) TodoTagHelper.TagFilter.All else TodoTagHelper.TagFilter.Tag(tag))
                                        },
                                        onClick = { onClickTask(task.id) },
                                        onLongClick = onLongClickTask?.let { handler -> { handler(task) } },
                                    )
                                }
                            }
                        }
                    } else if (activeFilter !is TodoFilter.Planned && viewMode == TodoTagHelper.TaskViewMode.BY_TAG) {
                        groupedTagBuckets.forEach { bucket ->
                            item(key = "group_header_${bucket.id}") {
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
                                        )
                                        Text(
                                            text = "${bucket.items.size}",
                                            style = MaterialTheme.typography.labelMedium,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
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
                                                placeholder = { Text(bucket.tag?.let { "添加到 #$it…" } ?: "添加未分类待办…") },
                                                singleLine = true,
                                                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                                                keyboardActions = KeyboardActions(onDone = {
                                                    val parsed = TodoTagHelper.parseQuickAddTags(
                                                        groupQuickAddTitle,
                                                        presetTags = bucket.tag?.let { listOf(it) }.orEmpty(),
                                                    )
                                                    if (parsed.title.isNotEmpty()) {
                                                        onCreateTask(
                                                            parsed.title,
                                                            activeFilter is TodoFilter.Today,
                                                            activeFilter is TodoFilter.Today || activeFilter is TodoFilter.Planned,
                                                            activeFilter is TodoFilter.Important,
                                                            parsed.tags,
                                                        )
                                                        groupQuickAddTitle = ""
                                                    }
                                                }),
                                                modifier = Modifier.weight(1f),
                                            )
                                            IconButton(
                                                onClick = {
                                                    onOpenSmartAdd(groupQuickAddTitle, { groupQuickAddTitle = "" }, bucket.tag)
                                                },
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
                                                enabled = groupQuickAddTitle.trim().isNotEmpty(),
                                                onClick = {
                                                    val parsed = TodoTagHelper.parseQuickAddTags(
                                                        groupQuickAddTitle,
                                                        presetTags = bucket.tag?.let { listOf(it) }.orEmpty(),
                                                    )
                                                    if (parsed.title.isNotEmpty()) {
                                                        onCreateTask(
                                                            parsed.title,
                                                            activeFilter is TodoFilter.Today,
                                                            activeFilter is TodoFilter.Today || activeFilter is TodoFilter.Planned,
                                                            activeFilter is TodoFilter.Important,
                                                            parsed.tags,
                                                        )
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
                            items(bucket.items, key = { it.id }) { task ->
                                SwipeToDeleteContainer(
                                    enabled = !isMultiSelectMode,
                                    onRequestDelete = { pendingDeleteTask = task },
                                    modifier = Modifier.animateItem(),
                                ) {
                                    TaskRowCard(
                                        task = task,
                                        listTitle = if (activeFilter is TodoFilter.CustomList && !isSearching) {
                                            null
                                        } else {
                                            listTitleForTask(task)
                                        },
                                        today = today,
                                        deferredError = deferredTaskErrors[task.id],
                                        selectionMode = isMultiSelectMode,
                                        isSelected = task.id in selectedTaskIds,
                                        onToggleSelection = { onToggleSelectTask(task.id) },
                                        onToggleComplete = { onToggleComplete(task) },
                                        onToggleImportant = { onToggleImportant(task) },
                                        onClickTag = { tag ->
                                            val same = selectedTag != null &&
                                                TodoTagHelper.tagKey(selectedTag) == TodoTagHelper.tagKey(tag)
                                            onChangeTagFilter(if (same) TodoTagHelper.TagFilter.All else TodoTagHelper.TagFilter.Tag(tag))
                                        },
                                        onClick = { onClickTask(task.id) },
                                        onLongClick = onLongClickTask?.let { handler -> { handler(task) } },
                                    )
                                }
                            }
                        }
                    } else {
                        val showReorderControls = !isMultiSelectMode &&
                            sortMode == TodoSortMode.MANUAL &&
                            activeFilter !is TodoFilter.Planned &&
                            !isSearching &&
                            tagFilter == TodoTagHelper.TagFilter.All &&
                            activeTasks.size > 1
                        itemsIndexed(activeTasks, key = { _, task -> task.id }) { index, task ->
                            SwipeToDeleteContainer(
                                enabled = !isMultiSelectMode && !showReorderControls,
                                onRequestDelete = { pendingDeleteTask = task },
                                modifier = Modifier.animateItem(),
                            ) {
                                TaskRowCard(
                                    task = task,
                                    listTitle = if (activeFilter is TodoFilter.CustomList && !isSearching) {
                                        null
                                    } else {
                                        listTitleForTask(task)
                                    },
                                    today = today,
                                    deferredError = deferredTaskErrors[task.id],
                                    selectionMode = isMultiSelectMode,
                                    isSelected = task.id in selectedTaskIds,
                                    onToggleSelection = { onToggleSelectTask(task.id) },
                                    onToggleComplete = { onToggleComplete(task) },
                                    onToggleImportant = { onToggleImportant(task) },
                                    onClickTag = { tag ->
                                        val same = selectedTag != null &&
                                            TodoTagHelper.tagKey(selectedTag) == TodoTagHelper.tagKey(tag)
                                        onChangeTagFilter(if (same) TodoTagHelper.TagFilter.All else TodoTagHelper.TagFilter.Tag(tag))
                                    },
                                    onClick = { onClickTask(task.id) },
                                    onLongClick = onLongClickTask?.let { handler -> { handler(task) } },
                                    showReorderControls = showReorderControls,
                                    canMoveUp = index > 0,
                                    canMoveDown = index < activeTasks.lastIndex,
                                    onMoveUp = { onReorderTasks(index, index - 1) },
                                    onMoveDown = { onReorderTasks(index, index + 1) },
                                )
                            }
                        }
                    }

                    if (completedTasks.isNotEmpty()) {
                        item(key = "completed_header") {
                            CompletedSectionToggleHeader(
                                count = completedTasks.size,
                                expanded = showCompleted,
                                onToggle = onToggleShowCompleted,
                            )
                        }
                        if (showCompleted) {
                            items(completedTasks, key = { it.id }) { task ->
                                SwipeToDeleteContainer(
                                    enabled = !isMultiSelectMode,
                                    onRequestDelete = { pendingDeleteTask = task },
                                    modifier = Modifier.animateItem(),
                                ) {
                                    TaskRowCard(
                                        task = task,
                                        listTitle = if (activeFilter is TodoFilter.CustomList && !isSearching) {
                                            null
                                        } else {
                                            listTitleForTask(task)
                                        },
                                        today = today,
                                        deferredError = deferredTaskErrors[task.id],
                                        selectionMode = isMultiSelectMode,
                                        isSelected = task.id in selectedTaskIds,
                                        onToggleSelection = { onToggleSelectTask(task.id) },
                                        onToggleComplete = { onToggleComplete(task) },
                                        onToggleImportant = { onToggleImportant(task) },
                                        onClickTag = { tag ->
                                            val same = selectedTag != null &&
                                                TodoTagHelper.tagKey(selectedTag) == TodoTagHelper.tagKey(tag)
                                            onChangeTagFilter(if (same) TodoTagHelper.TagFilter.All else TodoTagHelper.TagFilter.Tag(tag))
                                        },
                                        onClick = { onClickTask(task.id) },
                                        onLongClick = onLongClickTask?.let { handler -> { handler(task) } },
                                    )
                                }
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

    pendingDeleteTask?.let { target ->
        AlertDialog(
            onDismissRequest = { pendingDeleteTask = null },
            title = { Text("删除这条待办？") },
            text = { Text("「${target.value.title}」将被标记为已删除并同步到其他设备。") },
            confirmButton = {
                TextButton(
                    onClick = {
                        onDeleteTask(target)
                        pendingDeleteTask = null
                    },
                ) {
                    Text("删除", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingDeleteTask = null }) {
                    Text("取消")
                }
            },
        )
    }
}

internal fun matchesSearch(task: TodoTaskItem, listTitle: String?, query: String): Boolean {
    if (task.value.title.contains(query, ignoreCase = true)) return true
    if (!listTitle.isNullOrBlank() && listTitle.contains(query, ignoreCase = true)) return true
    val note = TodoJson.extractPlainTextNote(task.value.body)
    if (note.isNotEmpty() && note.contains(query, ignoreCase = true)) return true
    if (TodoTagHelper.matchesSearch(task.value.tags, query)) return true
    return task.value.checklistItems.any { it.displayName.contains(query, ignoreCase = true) }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun TaskRowCard(
    task: TodoTaskItem,
    listTitle: String?,
    today: LocalDate,
    onToggleComplete: () -> Unit,
    onToggleImportant: () -> Unit,
    onClick: () -> Unit,
    onLongClick: (() -> Unit)? = null,
    onClickTag: ((String) -> Unit)? = null,
    selectionMode: Boolean = false,
    isSelected: Boolean = false,
    onToggleSelection: (() -> Unit)? = null,
    showReorderControls: Boolean = false,
    canMoveUp: Boolean = false,
    canMoveDown: Boolean = false,
    onMoveUp: () -> Unit = {},
    onMoveDown: () -> Unit = {},
    deferredError: String? = null,
) {
    val completed = task.value.isCompleted
    val dueDisplay = remember(task.value.dueDateKey, today) {
        TodoDateUtils.formatDueDisplay(task.value.dueDateKey, today)
    }
    val hasNote = remember(task.value.body) {
        TodoJson.extractPlainTextNote(task.value.body).isNotEmpty()
    }
    val checklistTotal = task.value.checklistTotal
    val checklistDone = task.value.checklistDone
    val safeLinkCount = remember(task.id, task.version) { task.value.safeLinkedResources.size }
    val attachmentCount = task.value.attachments.size
    val taskTags = remember(task.id, task.version) { TodoTagHelper.readTaskTags(task.value.tags) }
    val reminderLabel = remember(
        task.value.isReminderOn,
        task.value.reminderDateTime,
        task.value.additionalReminders,
        task.value.dueDateKey,
        dueDisplay,
        today,
    ) {
        TodoDateUtils.formatTaskRemindersDisplay(
            task = task.value,
            omitDateMatchingDueKey = if (dueDisplay != null) task.value.dueDateKey else null,
        )
    }
    val recurrenceLabel = task.value.recurrence?.displayLabel

    val hasMeta = dueDisplay != null ||
        reminderLabel != null ||
        recurrenceLabel != null ||
        !listTitle.isNullOrBlank() ||
        hasNote ||
        checklistTotal > 0 ||
        attachmentCount > 0 ||
        safeLinkCount > 0 ||
        taskTags.isNotEmpty() ||
        !deferredError.isNullOrBlank()

    TaskCardShell(
        title = task.value.title,
        completed = completed,
        important = task.value.isImportant,
        checkContentDescription = if (completed) "取消完成" else "完成",
        onToggleComplete = onToggleComplete,
        onToggleImportant = onToggleImportant,
        onClick = onClick,
        onLongClick = onLongClick,
        hasMeta = hasMeta,
        selectionMode = selectionMode,
        isSelected = isSelected,
        onToggleSelection = onToggleSelection,
        trailingControls = if (showReorderControls) {
            {
                IconButton(
                    onClick = onMoveUp,
                    enabled = canMoveUp,
                    modifier = Modifier.size(32.dp),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_chevron_down),
                        contentDescription = "上移",
                        tint = if (canMoveUp) {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.3f)
                        },
                        modifier = Modifier
                            .size(16.dp)
                            .rotate(180f),
                    )
                }
                IconButton(
                    onClick = onMoveDown,
                    enabled = canMoveDown,
                    modifier = Modifier.size(32.dp),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_chevron_down),
                        contentDescription = "下移",
                        tint = if (canMoveDown) {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.3f)
                        },
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        } else {
            null
        },
        metaContent = {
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
            if (reminderLabel != null) {
                Text(
                    text = "提醒 $reminderLabel",
                    style = MaterialTheme.typography.labelSmall,
                    color = if (completed) {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    } else {
                        MaterialTheme.colorScheme.primary
                    },
                    maxLines = 1,
                )
            }
            if (recurrenceLabel != null) {
                Text(
                    text = "↻ $recurrenceLabel",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                )
            }
            if (checklistTotal > 0) {
                val stepColor = if (!completed && checklistDone == checklistTotal) {
                    MaterialTheme.colorScheme.primary
                } else {
                    MaterialTheme.colorScheme.onSurfaceVariant
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_checklist),
                        contentDescription = null,
                        tint = stepColor,
                        modifier = Modifier.size(12.dp),
                    )
                    Text(
                        text = "$checklistDone/$checklistTotal",
                        style = MaterialTheme.typography.labelSmall,
                        color = stepColor,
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
            if (attachmentCount > 0) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_image),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.8f),
                        modifier = Modifier.size(12.dp),
                    )
                    Text(
                        text = "$attachmentCount",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.8f),
                    )
                }
            }
            if (safeLinkCount > 0) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_link),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.8f),
                        modifier = Modifier.size(12.dp),
                    )
                    Text(
                        text = "$safeLinkCount",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.8f),
                    )
                }
            }
            if (!deferredError.isNullOrBlank()) {
                Surface(
                    shape = RoundedCornerShape(4.dp),
                    color = ImportantAmber.copy(alpha = 0.16f),
                ) {
                    Text(
                        text = "仅本地暂存",
                        style = MaterialTheme.typography.labelSmall,
                        color = ImportantAmber,
                        maxLines = 1,
                        modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp),
                    )
                }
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
        },
    )
}

@Composable
private fun DockedQuickAddBar(
    activeFilter: TodoFilter,
    selectedTag: String? = null,
    availableTags: List<String> = emptyList(),
    draftText: String,
    onDraftTextChange: (String) -> Unit,
    inMyDay: Boolean,
    onInMyDayChange: (Boolean) -> Unit,
    dueToday: Boolean,
    onDueTodayChange: (Boolean) -> Unit,
    important: Boolean,
    onImportantChange: (Boolean) -> Unit,
    onSubmit: (title: String, inMyDay: Boolean, dueToday: Boolean, important: Boolean, tags: List<String>) -> Unit,
    onOpenSmartAdd: (initialText: String, onClearInput: () -> Unit) -> Unit = { _, _ -> },
) {
    val text = draftText
    var isFocused by remember { mutableStateOf(false) }

    val parsedPreview = remember(text, selectedTag) {
        TodoTagHelper.parseQuickAddTags(text, selectedTag?.let { listOf(it) }.orEmpty())
    }
    val trailingQuery = remember(text) { TodoTagHelper.detectTrailingTagQuery(text) }
    val prefixTags = remember(text, trailingQuery) {
        trailingQuery?.let {
            TodoTagHelper.parseQuickAddTags(text.substring(0, it.rangeStart)).tags
        }.orEmpty()
    }
    val autocompleteTags = remember(isFocused, trailingQuery, availableTags, prefixTags) {
        if (!isFocused || trailingQuery == null) {
            emptyList()
        } else {
            TodoTagHelper.autocompleteCandidates(
                query = trailingQuery.query,
                existingTags = availableTags,
                excludeTags = prefixTags,
            )
        }
    }
    val trimmed = parsedPreview.title
    val titleLength = trimmed.codePointCount(0, trimmed.length)
    val titleTooLong = titleLength > TodoRepository.MAX_TITLE_LENGTH

    fun submit() {
        if (trimmed.isEmpty() || titleTooLong) return
        onSubmit(trimmed, inMyDay, dueToday, important, parsedPreview.tags)
        onDraftTextChange("")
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

            if (autocompleteTags.isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    autocompleteTags.forEach { candidate ->
                        val dotColor = tagAccent(candidate)
                        FilterChip(
                            selected = false,
                            onClick = {
                                onDraftTextChange(TodoTagHelper.applyTagAutocomplete(text, candidate))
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

            AnimatedVisibility(visible = isFocused || text.isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    FilterChip(
                        selected = inMyDay,
                        onClick = { onInMyDayChange(!inMyDay) },
                        label = { Text("我的一天") },
                        leadingIcon = {
                            Icon(
                                painter = painterResource(R.drawable.ic_today),
                                contentDescription = null,
                                modifier = Modifier.size(15.dp),
                            )
                        },
                    )
                    FilterChip(
                        selected = dueToday,
                        onClick = { onDueTodayChange(!dueToday) },
                        label = { Text("今天截止") },
                        leadingIcon = {
                            Icon(
                                painter = painterResource(R.drawable.ic_calendar),
                                contentDescription = null,
                                modifier = Modifier.size(15.dp),
                            )
                        },
                    )
                    FilterChip(
                        selected = important,
                        onClick = { onImportantChange(!important) },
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
                    parsedPreview.tags.take(3).forEach { tag ->
                        val dotColor = tagAccent(tag)
                        FilterChip(
                            selected = true,
                            onClick = {},
                            enabled = false,
                            leadingIcon = {
                                Box(
                                    modifier = Modifier
                                        .size(8.dp)
                                        .clip(CircleShape)
                                        .background(dotColor),
                                )
                            },
                            label = { Text("#$tag") },
                        )
                    }
                }
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                IconButton(
                    onClick = { onOpenSmartAdd(text) { onDraftTextChange("") } },
                    modifier = Modifier.size(36.dp),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_sparkles),
                        contentDescription = "智能添加",
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(20.dp),
                    )
                }

                Box(
                    modifier = Modifier
                        .weight(1f)
                        .clip(RoundedCornerShape(12.dp))
                        .background(MaterialTheme.colorScheme.surfaceVariant)
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                ) {
                    if (text.isEmpty()) {
                        Text(
                            text = "添加待办（支持 #标签）…",
                            style = MaterialTheme.typography.bodyLarge,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    BasicTextField(
                        value = text,
                        onValueChange = { onDraftTextChange(it) },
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
private fun GroupSelectorSection(
    existingGroups: List<TodoListGroupRef>,
    selectedGroupId: String?,
    creatingNewGroup: Boolean,
    newGroupName: String,
    newGroupTooLong: Boolean,
    onSelectGroup: (String?) -> Unit,
    onStartNewGroup: () -> Unit,
    onNewGroupNameChange: (String) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
            text = "所属分组",
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        Row(
            modifier = Modifier.horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            FilterChip(
                selected = !creatingNewGroup && selectedGroupId == null,
                onClick = { onSelectGroup(null) },
                label = { Text("无分组") },
            )
            existingGroups.forEach { group ->
                FilterChip(
                    selected = !creatingNewGroup && selectedGroupId == group.id,
                    onClick = { onSelectGroup(group.id) },
                    label = { Text(group.name) },
                )
            }
            FilterChip(
                selected = creatingNewGroup,
                onClick = onStartNewGroup,
                label = { Text("新建分组") },
            )
        }

        if (creatingNewGroup) {
            OutlinedTextField(
                value = newGroupName,
                onValueChange = onNewGroupNameChange,
                label = { Text("新分组名称") },
                isError = newGroupTooLong,
                supportingText = if (newGroupTooLong) {
                    { Text("分组名称最多 ${TodoRepository.MAX_TITLE_LENGTH} 个字符") }
                } else {
                    null
                },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

private fun resolveGroupSelection(
    creatingNewGroup: Boolean,
    trimmedNewGroup: String,
    selectedGroupId: String?,
    existingGroups: List<TodoListGroupRef>,
): TodoListGroupRef? = when {
    creatingNewGroup -> TodoListGroupRef(
        id = UUID.randomUUID().toString().lowercase(),
        name = trimmedNewGroup,
    )
    selectedGroupId != null -> existingGroups.firstOrNull { it.id == selectedGroupId }
    else -> null
}

@Composable
private fun CreateListDialog(
    existingGroups: List<TodoListGroupRef>,
    onDismiss: () -> Unit,
    onCreate: (title: String, group: TodoListGroupRef?) -> Unit,
) {
    var title by remember { mutableStateOf("") }
    var selectedGroupId by remember { mutableStateOf<String?>(null) }
    var creatingNewGroup by remember { mutableStateOf(false) }
    var newGroupName by remember { mutableStateOf("") }

    val trimmed = title.trim()
    val tooLong = trimmed.codePointCount(0, trimmed.length) > TodoRepository.MAX_TITLE_LENGTH
    val trimmedNewGroup = newGroupName.trim()
    val newGroupTooLong = trimmedNewGroup.codePointCount(0, trimmedNewGroup.length) > TodoRepository.MAX_TITLE_LENGTH
    val canCreate = trimmed.isNotEmpty() && !tooLong && (!creatingNewGroup || (trimmedNewGroup.isNotEmpty() && !newGroupTooLong))

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("新建清单") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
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
                GroupSelectorSection(
                    existingGroups = existingGroups,
                    selectedGroupId = selectedGroupId,
                    creatingNewGroup = creatingNewGroup,
                    newGroupName = newGroupName,
                    newGroupTooLong = newGroupTooLong,
                    onSelectGroup = { gid ->
                        creatingNewGroup = false
                        selectedGroupId = gid
                    },
                    onStartNewGroup = { creatingNewGroup = true },
                    onNewGroupNameChange = { newGroupName = it },
                )
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    val resolvedGroup = resolveGroupSelection(
                        creatingNewGroup = creatingNewGroup,
                        trimmedNewGroup = trimmedNewGroup,
                        selectedGroupId = selectedGroupId,
                        existingGroups = existingGroups,
                    )
                    onCreate(trimmed, resolvedGroup)
                },
                enabled = canCreate,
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

private data class AndroidCreateSharedRequest(
    val requestId: Long,
    val sourceListId: String?,
    val origin: String,
    val uid: String,
    val sessionId: String?,
)

@Composable
private fun ManageListDialog(
    list: TodoListItem,
    existingGroups: List<TodoListGroupRef>,
    authStatus: AuthStatus,
    showCopyToShared: Boolean,
    onDismiss: () -> Unit,
    onCopyToShared: () -> Unit,
    onSave: (titlePatch: String?, groupPatch: `fun`.yunle.todo.data.model.OptionalPatch<TodoListGroupRef?>) -> String?,
    onDelete: () -> Unit,
) {
    var title by remember(list.id) { mutableStateOf(list.value.title) }
    var selectedGroupId by remember(list.id) { mutableStateOf(list.value.groupId) }
    var creatingNewGroup by remember(list.id) { mutableStateOf(false) }
    var newGroupName by remember(list.id) { mutableStateOf("") }
    var titleDirty by remember(list.id) { mutableStateOf(false) }
    var groupDirty by remember(list.id) { mutableStateOf(false) }
    var saveError by remember(list.id) { mutableStateOf<String?>(null) }

    LaunchedEffect(list.id, list.version, list.value.title, list.value.groupId) {
        if (!titleDirty) {
            title = list.value.title
        }
        if (!groupDirty) {
            creatingNewGroup = false
            selectedGroupId = list.value.groupId
        }
    }

    val trimmed = title.trim()
    val tooLong = trimmed.codePointCount(0, trimmed.length) > TodoRepository.MAX_TITLE_LENGTH
    val trimmedNewGroup = newGroupName.trim()
    val newGroupTooLong = trimmedNewGroup.codePointCount(0, trimmedNewGroup.length) > TodoRepository.MAX_TITLE_LENGTH
    val canSave = trimmed.isNotEmpty() && !tooLong && (!creatingNewGroup || (trimmedNewGroup.isNotEmpty() && !newGroupTooLong))

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("管理清单") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedTextField(
                    value = title,
                    onValueChange = {
                        title = it
                        titleDirty = true
                        saveError = null
                    },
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

                GroupSelectorSection(
                    existingGroups = existingGroups,
                    selectedGroupId = selectedGroupId,
                    creatingNewGroup = creatingNewGroup,
                    newGroupName = newGroupName,
                    newGroupTooLong = newGroupTooLong,
                    onSelectGroup = { gid ->
                        creatingNewGroup = false
                        selectedGroupId = gid
                        groupDirty = true
                        saveError = null
                    },
                    onStartNewGroup = {
                        creatingNewGroup = true
                        groupDirty = true
                        saveError = null
                    },
                    onNewGroupNameChange = {
                        newGroupName = it
                        groupDirty = true
                        saveError = null
                    },
                )

                if (showCopyToShared) {
                    HorizontalDivider()
                    val copyLabel = when (authStatus) {
                        AuthStatus.AUTHENTICATED -> "复制为共享清单"
                        AuthStatus.REAUTH_REQUIRED -> "重新授权后可复制"
                        AuthStatus.GUEST -> "登录后可复制为共享清单"
                    }
                    OutlinedButton(
                        onClick = onCopyToShared,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(copyLabel)
                    }
                }

                if (!saveError.isNullOrBlank()) {
                    Text(
                        text = saveError!!,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    val currentGroup = if (list.value.groupId != null && list.value.groupName != null) {
                        TodoListGroupRef(list.value.groupId, list.value.groupName)
                    } else {
                        null
                    }
                    val titlePatch = if (titleDirty && trimmed != list.value.title.trim()) trimmed else null
                    val groupPatch = if (groupDirty) {
                        val resolvedGroup = resolveGroupSelection(
                            creatingNewGroup = creatingNewGroup,
                            trimmedNewGroup = trimmedNewGroup,
                            selectedGroupId = selectedGroupId,
                            existingGroups = existingGroups,
                        )
                        if (resolvedGroup != currentGroup) {
                            `fun`.yunle.todo.data.model.OptionalPatch.Set(resolvedGroup)
                        } else {
                            `fun`.yunle.todo.data.model.OptionalPatch.Unchanged
                        }
                    } else {
                        `fun`.yunle.todo.data.model.OptionalPatch.Unchanged
                    }
                    if (titlePatch == null && groupPatch is `fun`.yunle.todo.data.model.OptionalPatch.Unchanged) {
                        onDismiss()
                    } else {
                        val err = onSave(titlePatch, groupPatch)
                        if (err != null) {
                            saveError = err
                        }
                    }
                },
                enabled = canSave,
            ) {
                Text("保存")
            }
        },
        dismissButton = {
            Row {
                TextButton(
                    onClick = onDelete,
                ) {
                    Text(
                        text = "删除清单",
                        color = MaterialTheme.colorScheme.error,
                    )
                }
                TextButton(onClick = onDismiss) {
                    Text("关闭")
                }
            }
        },
    )
}

@Composable
internal fun BalanceRow(authManager: TodoAuthManager, uid: String, session: String, actionOnly: Boolean = false) {
    if (TodoConfig.DEPLOYMENT_ID != TodoConfig.OFFICIAL_DEPLOYMENT_ID) return
    val context = LocalContext.current
    var open by remember(uid, session) { mutableStateOf(false) }
    var balances by remember(uid, session) { mutableStateOf<`fun`.yunle.auth.YunleAccountBalances?>(null) }
    val scope = rememberCoroutineScope()
    var refresh by remember { mutableStateOf(0) }
    var balanceFailed by remember(uid, session) { mutableStateOf(false) }
    if (!actionOnly || open) {
        androidx.lifecycle.compose.LifecycleResumeEffect(uid, session, refresh) {
            val job = scope.launch {
                balanceFailed = false
                try {
                    balances = authManager.fetchBalances(uid, session)
                } catch (cancelled: kotlinx.coroutines.CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    balances = null
                    balanceFailed = true
                }
            }
            onPauseOrDispose { job.cancel() }
        }
    }
    val label = "AI 点数 ${balances?.formattedPoints ?: "—"} · 云币 ${balances?.coin ?: "—"}"
    if (actionOnly) {
        TextButton(onClick = { open = true }, modifier = Modifier.testTag("smart_add_balance")) { Text("查看账户余额") }
    } else {
        Row(Modifier.fillMaxWidth().testTag("account_balance").clickable { open = true }.padding(vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Text("账户余额", maxLines = 1)
            Spacer(Modifier.width(8.dp))
            Text("$label  ›", modifier = Modifier.weight(1f), textAlign = androidx.compose.ui.text.style.TextAlign.End, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis, style = MaterialTheme.typography.bodySmall)
        }
    }
    if (!open) return
    var history by remember { mutableStateOf(UsageHistory()) }
    var monthly by remember { mutableStateOf<Long?>(null) }
    var request by remember { mutableStateOf(0) }
    var failed by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(true) }
    LaunchedEffect(uid, session, request) {
        failed = false
        loading = true
        try {
            if (monthly == null) monthly = authManager.fetchUsageSummary(uid, session).aiPoints.netChargedMicroPoints
            history = history.append(authManager.listUsageTransactions(uid, session, history.cursor), uid)
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            failed = true
        } finally { loading = false }
    }
    AlertDialog(
        onDismissRequest = { open = false },
        title = { Text("账户余额") },
        text = {
            LazyColumn(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                item {
                    Text(label)
                    if (balanceFailed) TextButton(onClick = { refresh++ }) { Text("刷新余额") }
                }
                item { Text("本月云待办消耗 · AI 点数 " + (monthly?.let(::usagePoints) ?: "—")) }
                item { HorizontalDivider() }
                item { Text("最近使用", style = MaterialTheme.typography.titleSmall) }
                items(history.items, key = { it.id }) { row ->
                    val refund = row.type == "refund"
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text((if (row.appId == "todo-vision") "图片智能识别" else "文字智能识别") + if (refund) " · 退回" else "")
                            Text(java.text.DateFormat.getDateTimeInstance(2, 3).format(java.util.Date(row.createdAt)), style = MaterialTheme.typography.bodySmall)
                        }
                        Text((if (refund) "+" else "−") + usagePoints(kotlin.math.abs(row.chargedMicroPoints)))
                    }
                }
                item {
                    when {
                        loading -> Text("正在加载…")
                        failed -> TextButton(onClick = { request++ }, modifier = Modifier.testTag("account_usage_retry")) { Text("加载失败，重试") }
                        history.cursor != null -> TextButton(onClick = { request++ }, modifier = Modifier.testTag("account_usage_more")) { Text("查看更多记录") }
                        history.items.isEmpty() -> Text("暂无使用记录")
                    }
                }
            }
        },
        dismissButton = {
            TextButton(onClick = {
                val uri = Uri.parse(`fun`.yunle.auth.YunleAccountBalances.HISTORY_URL)
                runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, uri)) }
                    .onFailure { android.widget.Toast.makeText(context, "无法打开浏览器", android.widget.Toast.LENGTH_SHORT).show() }
            }) { Text("查看全部账户明细 ↗") }
        },
        confirmButton = { TextButton(onClick = { open = false }) { Text("完成") } },
    )
}

internal fun usagePoints(value: Long) = java.math.BigDecimal.valueOf(value, 3).stripTrailingZeros().toPlainString()

internal data class UsageHistory(
    val items: List<`fun`.yunle.auth.YunleUsageTransaction> = emptyList(),
    val cursor: String? = null,
) {
    fun append(page: `fun`.yunle.auth.YunleUsageTransactionPage, uid: String): UsageHistory {
        require(page.business == "todo" && page.uid == uid)
        return UsageHistory((items + page.items).distinctBy { it.id }, page.nextCursor)
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
private fun SyncInfoSheet(
    authManager: TodoAuthManager,
    authSnapshot: AuthSnapshot,
    updateManager: `fun`.yunle.todo.update.AppUpdateController? = null,
    syncState: SyncUiState,
    activeUid: String,
    pendingCount: Int,
    taskCount: Int,
    lastSyncedAt: Long?,
    localGuestTaskCount: Int,
    entitlements: TodoEntitlementsSnapshot?,
    isLoadingEntitlements: Boolean,
    startupViewOption: StartupViewOption = StartupViewOption.TODAY,
    onSelectStartupView: (StartupViewOption) -> Unit = {},
    myDayDisplayMode: MyDayDisplayMode = MyDayDisplayMode.INCLUDE_OVERDUE,
    onSelectMyDayDisplayMode: (MyDayDisplayMode) -> Unit = {},
    onDismiss: () -> Unit,
    onLogin: (switchAccount: Boolean) -> Unit,
    onSyncNow: () -> Unit,
    onRefreshEntitlements: (force: Boolean) -> Unit,
    onMigrateLocal: () -> Unit,
    onExportBackupJson: (expectedUid: String, expectedSessionId: String?) -> String,
    onImportBackupJson: (rawJson: String, expectedUid: String, expectedSessionId: String?) -> BackupImportOutcome,
    localCompletedCount: Int = 0,
    onPreviewCompletedCleanup: suspend (`fun`.yunle.todo.data.model.CompletedCleanupPreset) -> `fun`.yunle.todo.data.model.CompletedCleanupExecutionSummary = {
        `fun`.yunle.todo.data.model.CompletedCleanupExecutionSummary(0, 0, 0, false)
    },
    onExecuteCompletedCleanup: suspend (`fun`.yunle.todo.data.model.CompletedCleanupPreset) -> `fun`.yunle.todo.data.model.CompletedCleanupExecutionSummary = {
        `fun`.yunle.todo.data.model.CompletedCleanupExecutionSummary(0, 0, 0, false)
    },
    onCheckLegacyMicrosoft: suspend () -> Boolean = { false },
    onDisconnectLegacyMicrosoft: suspend (expectedUid: String, expectedSessionId: String?) -> Result<Unit> = { _, _ -> Result.success(Unit) },
    onSignOut: () -> Unit,
    onOpenSmartAdd: () -> Unit = {},
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val lifecycleOwner = LocalLifecycleOwner.current
    var legacyMsConnected by remember { mutableStateOf(false) }
    var isDisconnectingLegacyMs by remember { mutableStateOf(false) }
    var pendingDisconnectLegacyMsTarget by remember { mutableStateOf<Pair<String, String?>?>(null) }
    var legacyMsFeedback by remember { mutableStateOf<String?>(null) }
    var showCleanupCompletedDialog by remember { mutableStateOf(false) }
    LaunchedEffect(authSnapshot.status, activeUid, authSnapshot.sessionId) {
        pendingDisconnectLegacyMsTarget = null
        if (authSnapshot.status == AuthStatus.AUTHENTICATED) {
            if (entitlements == null) {
                onRefreshEntitlements(false)
            }
            legacyMsFeedback = null
            legacyMsConnected = onCheckLegacyMicrosoft()
        } else {
            legacyMsConnected = false
            legacyMsFeedback = null
        }
    }
    var backupFeedback by remember { mutableStateOf<String?>(null) }
    var pendingExportTarget by remember { mutableStateOf<Pair<String, String?>?>(null) }
    var pendingImportTarget by remember { mutableStateOf<Pair<String, String?>?>(null) }
    val windowInfo = LocalWindowInfo.current
    var widgetPinFeedback by remember { mutableStateOf<WidgetPinFeedback?>(null) }
    var widgetPinWatchJob by remember { mutableStateOf<Job?>(null) }
    DisposableEffect(Unit) {
        onDispose {
            widgetPinWatchJob?.cancel()
        }
    }
    val triggerPinWidget: (String, Class<*>) -> Unit = { label, providerClass ->
        widgetPinWatchJob?.cancel()
        widgetPinWatchJob = null
        val beforeIds = getBoundWidgetIds(context, providerClass)
        when (launchSystemPinWidgetRequest(context, providerClass)) {
            WidgetPinLaunchResult.UNSUPPORTED -> {
                widgetPinFeedback = buildUnsupportedPinFeedback(label)
            }

            WidgetPinLaunchResult.LAUNCHED -> {
                widgetPinWatchJob = scope.launch {
                    monitorPinWidgetOutcome(
                        widgetLabel = label,
                        providerClass = providerClass,
                        beforeIds = beforeIds,
                        readCurrentIds = { getBoundWidgetIds(context, providerClass) },
                        isHostForegroundFocused = {
                            windowInfo.isWindowFocused &&
                                lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
                        },
                        onFeedback = { widgetPinFeedback = it },
                    )
                }
            }
        }
    }
    var sheetPage by rememberSaveable { mutableStateOf("main") }
    var hasNotificationPermission by remember {
        mutableStateOf(checkNotificationPermission(context))
    }
    DisposableEffect(lifecycleOwner, context) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                hasNotificationPermission = checkNotificationPermission(context)
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
        }
    }
    val exportLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.CreateDocument("application/json"),
    ) { uri ->
        val exportTarget = pendingExportTarget
        pendingExportTarget = null
        if (uri == null || exportTarget == null) return@rememberLauncherForActivityResult
        scope.launch {
            val outcome = withContext(Dispatchers.IO) {
                runCatching {
                    val json = onExportBackupJson(exportTarget.first, exportTarget.second)
                    context.contentResolver.openOutputStream(uri)?.use { stream ->
                        stream.write(json.toByteArray(Charsets.UTF_8))
                    } ?: error("无法打开写入目标文件")
                }
            }
            backupFeedback = outcome.fold(
                onSuccess = { "已导出当前分区 JSON 备份" },
                onFailure = { err -> "导出备份失败：${err.message ?: "未知错误"}" },
            )
        }
    }
    val importLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        val importTarget = pendingImportTarget
        pendingImportTarget = null
        if (uri == null || importTarget == null) return@rememberLauncherForActivityResult
        scope.launch {
            val outcome = withContext(Dispatchers.IO) {
                runCatching {
                    val maxBytes = 10 * 1024 * 1024
                    val bytes = context.contentResolver.openInputStream(uri)?.use { stream ->
                        val buffer = ByteArray(16 * 1024)
                        val out = java.io.ByteArrayOutputStream()
                        var total = 0
                        while (true) {
                            val read = stream.read(buffer)
                            if (read <= 0) break
                            total += read
                            if (total > maxBytes) {
                                error("文件超过 10 MB 上限")
                            }
                            out.write(buffer, 0, read)
                        }
                        out.toByteArray()
                    } ?: error("无法读取备份文件")
                    val rawJson = bytes.toString(Charsets.UTF_8)
                    onImportBackupJson(rawJson, importTarget.first, importTarget.second)
                }
            }
            backupFeedback = outcome.fold(
                onSuccess = { res ->
                    if (res.listsImported == 0 && res.tasksImported == 0 && res.skipped > 0) {
                        "备份内 ${res.skipped} 条记录均已存在，无需重复导入"
                    } else {
                        "已导入 ${res.listsImported} 个清单和 ${res.tasksImported} 条待办（跳过 ${res.skipped} 项已存在）"
                    }
                },
                onFailure = { err -> "导入备份失败：${err.message ?: "未知错误"}" },
            )
        }
    }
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
        when (sheetPage) {
            "about" -> {
                AboutSheetContent(
                    updateManager = updateManager,
                    onBack = { sheetPage = "main" },
                    onDismiss = onDismiss,
                )
                return@ModalBottomSheet
            }

            "data_integrations" -> {
                DataAndIntegrationsSheetContent(
                    partitionLabel = if (authSnapshot.status == AuthStatus.GUEST) "本地离线" else "当前云端账号",
                    backupFeedback = backupFeedback,
                    showLegacyMicrosoftDisconnect = authSnapshot.status == AuthStatus.AUTHENTICATED && legacyMsConnected,
                    isDisconnectingLegacyMs = isDisconnectingLegacyMs,
                    legacyMsFeedback = legacyMsFeedback,
                    onExportBackup = {
                        pendingExportTarget = activeUid to authSnapshot.sessionId
                        val fileName = "yunle-todo-backup-${LocalDate.now()}.json"
                        exportLauncher.launch(fileName)
                    },
                    onImportBackup = {
                        pendingImportTarget = activeUid to authSnapshot.sessionId
                        importLauncher.launch(arrayOf("application/json", "text/plain"))
                    },
                    onOpenCleanupCompleted = {
                        showCleanupCompletedDialog = true
                    },
                    onOpenWebUrl = { url ->
                        runCatching {
                            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                        }
                    },
                    onRequestDisconnectLegacyMs = {
                        pendingDisconnectLegacyMsTarget = activeUid to authSnapshot.sessionId
                    },
                    onBack = { sheetPage = "main" },
                    onDismiss = onDismiss,
                    onOpenSmartAdd = onOpenSmartAdd,
                )
                return@ModalBottomSheet
            }
        }

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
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
                            Text(if (TodoConfig.activeServer == null) "登录云乐坊账号同步" else "登录自建账号同步")
                        }
                    }
                }

                AuthStatus.REAUTH_REQUIRED -> {
                    val accountDisplay = authSnapshot.displayName?.takeIf { it.isNotBlank() } ?: activeUid
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = MaterialTheme.colorScheme.error.copy(alpha = 0.1f),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier.padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                AccountAvatar(
                                    authSnapshot = authSnapshot,
                                    tint = MaterialTheme.colorScheme.error,
                                    size = 36.dp,
                                )
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = "登录状态已失效（$accountDisplay）",
                                        style = MaterialTheme.typography.labelLarge,
                                        color = MaterialTheme.colorScheme.error,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    if (accountDisplay != activeUid) {
                                        Text(
                                            text = "UID：$activeUid",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }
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
                    val accountDisplay = authSnapshot.displayName?.takeIf { it.isNotBlank() } ?: activeUid
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier.padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                AccountAvatar(
                                    authSnapshot = authSnapshot,
                                    tint = MaterialTheme.colorScheme.primary,
                                    size = 38.dp,
                                )
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = accountDisplay,
                                        style = MaterialTheme.typography.labelLarge,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = if (accountDisplay != activeUid) {
                                            "UID：$activeUid"
                                        } else {
                                            if (TodoConfig.activeServer == null) "已连接云乐坊账号" else "已连接自建账号"
                                        },
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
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

                            if (TodoConfig.DEPLOYMENT_ID == TodoConfig.OFFICIAL_DEPLOYMENT_ID &&
                                authSnapshot.status == AuthStatus.AUTHENTICATED && authSnapshot.uid == activeUid
                            ) {
                                authSnapshot.sessionId?.let { session ->
                                    androidx.compose.runtime.key(activeUid, session) {
                                        BalanceRow(authManager, activeUid, session)
                                    }
                                }
                            }

                            if (entitlements != null) {
                                HorizontalDivider(
                                    modifier = Modifier.padding(vertical = 4.dp),
                                    color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.6f),
                                )
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    val badgeLabel = when (entitlements.tier) {
                                        "member" -> "云乐坊会员"
                                        "self_hosted" -> "自建模式"
                                        else -> if (entitlements.membershipStatus == "unavailable") {
                                            "会员状态待确认"
                                        } else {
                                            "免费基础版"
                                        }
                                    }
                                    val badgeColor = when (entitlements.tier) {
                                        "member" -> ImportantAmber
                                        "self_hosted" -> MaterialTheme.colorScheme.onSurfaceVariant
                                        else -> if (entitlements.membershipStatus == "unavailable") {
                                            ImportantAmber
                                        } else {
                                            MaterialTheme.colorScheme.primary
                                        }
                                    }
                                    Surface(
                                        shape = RoundedCornerShape(999.dp),
                                        color = badgeColor.copy(alpha = 0.14f),
                                    ) {
                                        Text(
                                            text = badgeLabel,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = badgeColor,
                                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                                        )
                                    }
                                    IconButton(
                                        onClick = { onRefreshEntitlements(true) },
                                        enabled = !isLoadingEntitlements,
                                        modifier = Modifier.size(32.dp),
                                    ) {
                                        if (isLoadingEntitlements) {
                                            CircularProgressIndicator(
                                                modifier = Modifier.size(14.dp),
                                                strokeWidth = 2.dp,
                                            )
                                        } else {
                                            Icon(
                                                painter = painterResource(R.drawable.ic_sync),
                                                contentDescription = "刷新账号资料与会员状态",
                                                modifier = Modifier.size(16.dp),
                                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                        }
                                    }
                                }

                                if (entitlements.attachments.enabled) {
                                    if (entitlements.attachments.quotaUnavailable || entitlements.attachments.quota == null) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                        ) {
                                            Text(
                                                text = "共享云盘",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                            Text(
                                                text = "云盘配额暂不可用",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = ImportantAmber,
                                            )
                                        }
                                    } else {
                                        val quota = entitlements.attachments.quota
                                        val occupied = (quota.usedBytes + quota.reservedBytes).coerceAtLeast(0L)
                                        val progress = if (quota.quotaBytes > 0L) {
                                            (occupied.toFloat() / quota.quotaBytes.toFloat()).coerceIn(0f, 1f)
                                        } else {
                                            1f
                                        }
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                        ) {
                                            Text(
                                                text = "共享云盘",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                            Text(
                                                text = "${formatAndroidStorageBytes(occupied)} / ${formatAndroidStorageBytes(quota.quotaBytes)}",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = if (quota.isOverQuota) {
                                                    MaterialTheme.colorScheme.error
                                                } else {
                                                    MaterialTheme.colorScheme.onSurface
                                                },
                                            )
                                        }
                                        LinearProgressIndicator(
                                            progress = { progress },
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .height(4.dp)
                                                .clip(RoundedCornerShape(999.dp)),
                                            color = if (quota.isOverQuota) {
                                                MaterialTheme.colorScheme.error
                                            } else {
                                                MaterialTheme.colorScheme.primary
                                            },
                                        )
                                    }
                                }

                                val maxTasks = entitlements.limits.maxTasks
                                if (maxTasks != null) {
                                    val liveCount = entitlements.usage.totalLiveTasks
                                    val completedCount = (liveCount - entitlements.usage.activeTasks).coerceAtLeast(0)
                                    val nearLimit = liveCount >= (maxTasks * 4) / 5
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        Text(
                                            text = "待办条数",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                        Text(
                                            text = "$liveCount / $maxTasks",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = if (nearLimit) ImportantAmber else MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                    if (completedCount > 0 || nearLimit) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                            verticalAlignment = Alignment.CenterVertically,
                                        ) {
                                            Text(
                                                text = "含已完成 $completedCount 条",
                                                style = MaterialTheme.typography.labelSmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                            TextButton(
                                                onClick = { showCleanupCompletedDialog = true },
                                                modifier = Modifier.testTag("account_quota_cleanup_completed_button"),
                                            ) {
                                                Text("清理已完成", style = MaterialTheme.typography.labelSmall)
                                            }
                                        }
                                    }
                                }
                            } else if (isLoadingEntitlements) {
                                Text(
                                    text = "正在同步账号权益与云盘配额…",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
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
                            Text("导入本机离线数据 ($localGuestTaskCount 项)")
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

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

            SyncServerSettings()

            Surface(
                shape = RoundedCornerShape(12.dp),
                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                modifier = Modifier.fillMaxWidth(),
                onClick = { sheetPage = "data_integrations" },
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_tune),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(20.dp),
                    )
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = "数据与集成",
                            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                        )
                        Text(
                            text = "JSON 备份、微软搬家与 Dot. 墨水屏",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Icon(
                        painter = painterResource(R.drawable.ic_chevron_right),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = "启动默认视图",
                    style = MaterialTheme.typography.labelLarge,
                )
                Text(
                    text = "决定每次打开应用时默认进入的页面，仅保存在本机",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    StartupViewOption.entries.forEach { option ->
                        FilterChip(
                            selected = startupViewOption == option,
                            onClick = { onSelectStartupView(option) },
                            label = { Text(option.label) },
                            modifier = Modifier.testTag("settings_startup_view_${option.key}"),
                        )
                    }
                }
            }

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = "我的一天展示规则",
                    style = MaterialTheme.typography.labelLarge,
                )
                Text(
                    text = myDayDisplayMode.description,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    MyDayDisplayMode.entries.forEach { mode ->
                        FilterChip(
                            selected = myDayDisplayMode == mode,
                            onClick = { onSelectMyDayDisplayMode(mode) },
                            label = { Text(mode.label) },
                            modifier = Modifier.testTag("settings_myday_strategy_${mode.key}"),
                        )
                    }
                }
            }

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = "桌面小部件",
                    style = MaterialTheme.typography.labelLarge,
                )
                Text(
                    text = "一键添加到手机桌面，随时查看与勾选待办",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    FilterChip(
                        selected = false,
                        onClick = {
                            triggerPinWidget("我的一天", MyDayWidgetReceiver::class.java)
                        },
                        label = { Text("我的一天") },
                        modifier = Modifier.testTag("settings_pin_widget_my_day"),
                    )
                    FilterChip(
                        selected = false,
                        onClick = {
                            triggerPinWidget("待办清单", TodoListWidgetReceiver::class.java)
                        },
                        label = { Text("待办清单") },
                        modifier = Modifier.testTag("settings_pin_widget_list"),
                    )
                    FilterChip(
                        selected = false,
                        onClick = {
                            triggerPinWidget("快速添加", QuickAddWidgetReceiver::class.java)
                        },
                        label = { Text("快速添加") },
                        modifier = Modifier.testTag("settings_pin_widget_quick_add"),
                    )
                }
                widgetPinFeedback?.let { feedback ->
                    val containerColor = when (feedback.tone) {
                        WidgetPinTone.WARNING -> MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.45f)
                        WidgetPinTone.SUCCESS -> MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.45f)
                        WidgetPinTone.INFO -> MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.6f)
                    }
                    val titleColor = when (feedback.tone) {
                        WidgetPinTone.WARNING -> MaterialTheme.colorScheme.error
                        WidgetPinTone.SUCCESS -> MaterialTheme.colorScheme.primary
                        WidgetPinTone.INFO -> MaterialTheme.colorScheme.onSurface
                    }
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = containerColor,
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("settings_pin_widget_feedback"),
                    ) {
                        Column(
                            modifier = Modifier.padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = feedback.title,
                                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                color = titleColor,
                            )
                            if (!feedback.detail.isNullOrBlank()) {
                                Text(
                                    text = feedback.detail,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            if (feedback.showPermissionSettingsAction) {
                                Row(
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    OutlinedButton(
                                        onClick = { openWidgetPermissionSettings(context) },
                                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                                        modifier = Modifier.testTag("settings_pin_widget_open_permissions"),
                                    ) {
                                        Text("前往权限设置")
                                    }
                                    val retryLabel = feedback.retryWidgetLabel
                                    val retryProvider = feedback.retryProviderClass
                                    if (retryLabel != null && retryProvider != null) {
                                        TextButton(
                                            onClick = { triggerPinWidget(retryLabel, retryProvider) },
                                            modifier = Modifier.testTag("settings_pin_widget_retry"),
                                        ) {
                                            Text("重试")
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = "提醒与后台权限",
                    style = MaterialTheme.typography.labelLarge,
                )
                val notifText = if (hasNotificationPermission) "通知权限：已开启" else "通知权限：未开启"
                Text(
                    text = notifText,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (hasNotificationPermission) {
                        MaterialTheme.colorScheme.primary
                    } else {
                        MaterialTheme.colorScheme.error
                    },
                )
                Text(
                    text = "为保证定时提醒准时送达，建议开启通知权限，并在系统应用管理中将省电策略设为无限制 / 允许自启动。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedButton(onClick = { openNotificationSettings(context) }) {
                        Text("通知设置")
                    }
                    OutlinedButton(onClick = { openAppDetailsSettings(context) }) {
                        Text("省电与自启动")
                    }
                }
            }

            if (authSnapshot.status == AuthStatus.AUTHENTICATED && TodoConfig.ACCOUNT_MANAGEMENT_URL.isNotEmpty()) {
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

                OutlinedButton(
                    onClick = {
                        runCatching {
                            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(TodoConfig.ACCOUNT_MANAGEMENT_URL)))
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("账号管理与注销")
                }
            }

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

            Surface(
                shape = RoundedCornerShape(12.dp),
                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                modifier = Modifier.fillMaxWidth(),
                onClick = { sheetPage = "about" },
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        painter = painterResource(R.drawable.ic_info),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(20.dp),
                    )
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = "关于",
                            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                        )
                        Text(
                            text = "云乐坊作品 · 社交媒体 · 隐私政策",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Text(
                        text = "v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Icon(
                        painter = painterResource(R.drawable.ic_chevron_right),
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = onDismiss) {
                    Text("关闭")
                }
            }
        }
    }

    pendingDisconnectLegacyMsTarget?.let { disconnectTarget ->
        AlertDialog(
            onDismissRequest = { if (!isDisconnectingLegacyMs) pendingDisconnectLegacyMsTarget = null },
            title = { Text("断开旧版微软 To Do 授权？") },
            text = { Text("将清理云端保存的历史微软刷新凭证（已导入的待办不受影响）。后续可通过网页版发起单向搬家。") },
            confirmButton = {
                TextButton(
                    enabled = !isDisconnectingLegacyMs,
                    onClick = {
                        isDisconnectingLegacyMs = true
                        legacyMsFeedback = null
                        scope.launch {
                            val res = onDisconnectLegacyMicrosoft(disconnectTarget.first, disconnectTarget.second)
                            isDisconnectingLegacyMs = false
                            pendingDisconnectLegacyMsTarget = null
                            res.fold(
                                onSuccess = {
                                    if (activeUid == disconnectTarget.first && authSnapshot.sessionId == disconnectTarget.second) {
                                        legacyMsConnected = false
                                        legacyMsFeedback = "已断开旧版微软 To Do 云端授权"
                                    }
                                },
                                onFailure = { err ->
                                    if (activeUid == disconnectTarget.first && authSnapshot.sessionId == disconnectTarget.second) {
                                        legacyMsFeedback = "断开失败：${err.message ?: "请稍后重试"}"
                                    }
                                },
                            )
                        }
                    },
                ) {
                    Text("确认断开", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(
                    enabled = !isDisconnectingLegacyMs,
                    onClick = { pendingDisconnectLegacyMsTarget = null },
                ) {
                    Text("取消")
                }
            },
        )
    }

    if (showCleanupCompletedDialog) {
        CleanupCompletedDialog(
            isAuthenticated = authSnapshot.status == AuthStatus.AUTHENTICATED,
            entitlements = entitlements,
            localCompletedCount = localCompletedCount,
            onPreview = onPreviewCompletedCleanup,
            onExecute = onExecuteCompletedCleanup,
            onCleaned = { summary ->
                val attNote = if (summary.affectedAttachmentCount > 0) {
                    "，并同步清理 ${summary.affectedAttachmentCount} 个附件"
                } else {
                    ""
                }
                backupFeedback = "已清理 ${summary.deletedCount} 条已完成待办$attNote"
            },
            onDismiss = { showCleanupCompletedDialog = false },
        )
    }
}

@Composable
private fun DataAndIntegrationsSheetContent(
    partitionLabel: String,
    backupFeedback: String?,
    showLegacyMicrosoftDisconnect: Boolean,
    isDisconnectingLegacyMs: Boolean,
    legacyMsFeedback: String?,
    onExportBackup: () -> Unit,
    onImportBackup: () -> Unit,
    onOpenCleanupCompleted: () -> Unit = {},
    onOpenWebUrl: (String) -> Unit,
    onRequestDisconnectLegacyMs: () -> Unit,
    onBack: () -> Unit,
    onDismiss: () -> Unit,
    onOpenSmartAdd: () -> Unit = {},
) {
    BackHandler(onBack = onBack)

    val microsoftImportUrl = remember { TodoConfig.microsoftImportUrl() }
    val integrationsUrl = remember { TodoConfig.integrationsUrl() }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp)
            .padding(bottom = 28.dp)
            .navigationBarsPadding(),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(
                onClick = onBack,
                modifier = Modifier.size(36.dp),
            ) {
                Icon(
                    painter = painterResource(R.drawable.ic_arrow_back),
                    contentDescription = "返回设置",
                    tint = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.size(20.dp),
                )
            }
            Text(
                text = "数据与集成",
                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                modifier = Modifier.padding(start = 4.dp),
            )
            Spacer(modifier = Modifier.weight(1f))
            TextButton(onClick = onDismiss) {
                Text("关闭")
            }
        }

        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                text = "JSON 本地备份",
                style = MaterialTheme.typography.labelLarge,
            )
            Text(
                text = "仅导出或恢复当前分区（$partitionLabel）的清单与待办，导入时自动去重。JSON 备份仅包含任务文本与附件元数据，不包含图片文件本身。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            OutlinedButton(
                onClick = onExportBackup,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text("导出当前分区 JSON 备份")
            }
            OutlinedButton(
                onClick = onImportBackup,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text("导入 JSON 备份恢复")
            }
            OutlinedButton(
                onClick = onOpenCleanupCompleted,
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("data_backup_cleanup_completed_button"),
            ) {
                Text("清理已完成待办")
            }
            if (!backupFeedback.isNullOrBlank()) {
                Text(
                    text = backupFeedback,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (backupFeedback.startsWith("导出备份失败") || backupFeedback.startsWith("导入备份失败")) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.primary
                    },
                )
            }
        }

        OutlinedButton(onClick = onOpenSmartAdd, modifier = Modifier.fillMaxWidth()) {
            Icon(
                painter = painterResource(R.drawable.ic_sparkles),
                contentDescription = null,
                modifier = Modifier.size(18.dp),
            )
            Spacer(Modifier.width(8.dp))
            Text("智能添加")
        }

        if (microsoftImportUrl != null) {
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = "从微软 To Do 搬家",
                    style = MaterialTheme.typography.labelLarge,
                )
                Text(
                    text = "通过网页版发起短时只读授权进行单向搬家（支持按清单预览与去重补录），完成后自动同步到本机。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                OutlinedButton(
                    onClick = { onOpenWebUrl(microsoftImportUrl) },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("在网页版打开搬家向导")
                }
                if (showLegacyMicrosoftDisconnect) {
                    TextButton(
                        enabled = !isDisconnectingLegacyMs,
                        onClick = onRequestDisconnectLegacyMs,
                    ) {
                        Text(
                            text = if (isDisconnectingLegacyMs) "断开中…" else "断开旧版微软 To Do 授权",
                            color = MaterialTheme.colorScheme.error,
                        )
                    }
                }
                if (!legacyMsFeedback.isNullOrBlank()) {
                    Text(
                        text = legacyMsFeedback,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        if (integrationsUrl != null) {
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = "外部集成",
                    style = MaterialTheme.typography.labelLarge,
                )
                Text(
                    text = "Dot. 墨水屏：在网页版完成绑定后，云端会在待办变更时向墨水屏推送摘要。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                OutlinedButton(
                    onClick = { onOpenWebUrl(integrationsUrl) },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("在网页版配置 Dot. 墨水屏")
                }
            }
        }
    }
}

@Composable
private fun MultiSelectBatchActionBar(
    selectedCount: Int,
    willComplete: Boolean,
    willAddMyDay: Boolean,
    willMarkImportant: Boolean,
    onToggleComplete: () -> Unit,
    onMove: () -> Unit,
    onToggleMyDay: () -> Unit,
    onToggleImportant: () -> Unit,
    onDelete: () -> Unit,
) {
    val enabled = selectedCount > 0
    Surface(
        color = MaterialTheme.colorScheme.surface,
        tonalElevation = 3.dp,
        shadowElevation = 6.dp,
        modifier = Modifier
            .fillMaxWidth()
            .navigationBarsPadding()
            .testTag("android_multiselect_action_bar"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 6.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.SpaceEvenly,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                BatchActionBarItem(
                    iconRes = R.drawable.ic_check,
                    label = if (willComplete) "完成" else "未完成",
                    enabled = enabled,
                    onClick = onToggleComplete,
                    modifier = Modifier.testTag("android_batch_complete"),
                )
                BatchActionBarItem(
                    iconRes = R.drawable.ic_folder,
                    label = "移动",
                    enabled = enabled,
                    onClick = onMove,
                    modifier = Modifier.testTag("android_batch_move"),
                )
                BatchActionBarItem(
                    iconRes = R.drawable.ic_today,
                    label = if (willAddMyDay) "今日" else "移出今日",
                    enabled = enabled,
                    onClick = onToggleMyDay,
                    modifier = Modifier.testTag("android_batch_myday"),
                )
                BatchActionBarItem(
                    iconRes = if (willMarkImportant) R.drawable.ic_star else R.drawable.ic_star_outline,
                    label = if (willMarkImportant) "重要" else "取消星标",
                    enabled = enabled,
                    onClick = onToggleImportant,
                    modifier = Modifier.testTag("android_batch_important"),
                )
                BatchActionBarItem(
                    iconRes = R.drawable.ic_delete,
                    label = "删除",
                    enabled = enabled,
                    tint = if (enabled) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.38f),
                    onClick = onDelete,
                    modifier = Modifier.testTag("android_batch_delete"),
                )
            }
        }
    }
}

@Composable
private fun BatchActionBarItem(
    iconRes: Int,
    label: String,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tint: Color = if (enabled) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.38f),
) {
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(2.dp),
        modifier = modifier
            .clip(RoundedCornerShape(10.dp))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
    ) {
        Icon(
            painter = painterResource(iconRes),
            contentDescription = label,
            tint = tint,
            modifier = Modifier.size(20.dp),
        )
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = tint,
            maxLines = 1,
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun BatchMoveToListSheet(
    selectedCount: Int,
    lists: List<TodoListItem>,
    onDismiss: () -> Unit,
    onMoveToList: (String?) -> Unit,
) {
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = MaterialTheme.colorScheme.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = "将选中的 $selectedCount 项移至…",
                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                modifier = Modifier.padding(bottom = 8.dp),
            )
            TextButton(
                onClick = { onMoveToList(null) },
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text("收集箱", modifier = Modifier.fillMaxWidth())
            }
            if (lists.isNotEmpty()) {
                HorizontalDivider(modifier = Modifier.padding(vertical = 4.dp))
            }
            LazyColumn(modifier = Modifier.height((lists.size * 52).coerceAtMost(320).dp)) {
                items(lists, key = { it.id }) { list ->
                    TextButton(
                        onClick = { onMoveToList(list.id) },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = list.value.title,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun DeleteListConfirmDialog(
    listTitle: String,
    taskCount: Int,
    onDismiss: () -> Unit,
    onConfirm: (deleteTasks: Boolean) -> Unit,
) {
    var deleteTasks by remember(listTitle, taskCount) { mutableStateOf(false) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("删除清单「$listTitle」？") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                if (taskCount > 0) {
                    Text(
                        text = "该清单下还有 $taskCount 条待办（含已完成），请选择处理方式：",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = if (!deleteTasks) MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.25f) else MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.35f),
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .clickable { deleteTasks = false }
                            .testTag("android_delete_list_move_option"),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 8.dp),
                        ) {
                            RadioButton(selected = !deleteTasks, onClick = { deleteTasks = false })
                            Column {
                                Text("仅删除清单（待办移至收集箱）", style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium))
                                Text("保留所有待办，自动移回收集箱并同步。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = if (deleteTasks) MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.35f) else MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.35f),
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .clickable { deleteTasks = true }
                            .testTag("android_delete_list_purge_option"),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 8.dp),
                        ) {
                            RadioButton(selected = deleteTasks, onClick = { deleteTasks = true })
                            Column {
                                Text(
                                    "同时删除清单与这 $taskCount 条待办",
                                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                                    color = MaterialTheme.colorScheme.error,
                                )
                                Text(
                                    "清单内的所有待办（含已完成）将被永久删除并同步到云端，无法恢复。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    }
                } else {
                    Text(
                        text = "删除操作会同步到云端，确认后无法恢复该清单。",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = { onConfirm(taskCount > 0 && deleteTasks) },
                modifier = Modifier.testTag("android_delete_list_confirm"),
            ) {
                Text(
                    text = if (taskCount > 0 && deleteTasks) "确认删除全部" else "确认删除",
                    color = MaterialTheme.colorScheme.error,
                )
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("取消")
            }
        },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AddExistingTasksSheet(
    targetList: TodoListItem,
    tasks: List<TodoTaskItem>,
    lists: List<TodoListItem>,
    today: LocalDate,
    onDismiss: () -> Unit,
    onConfirmMove: (Set<String>) -> Unit,
) {
    var query by remember(targetList.id) { mutableStateOf("") }
    var includeCompleted by remember(targetList.id) { mutableStateOf(false) }
    var selectedIds by remember(targetList.id) { mutableStateOf(emptySet<String>()) }

    val listTitles = remember(lists) { lists.associate { it.id to it.value.title } }
    val candidates = remember(tasks, targetList.id, query, includeCompleted, listTitles) {
        val trimmed = query.trim()
        tasks.filter { task ->
            if (task.value.listId == targetList.id) return@filter false
            if (!includeCompleted && task.value.isCompleted) return@filter false
            if (trimmed.isEmpty()) return@filter true
            val listTitle = task.value.listId?.let { listTitles[it] } ?: "收集箱"
            matchesSearch(task, listTitle, trimmed)
        }.sortedWith(
            compareBy<TodoTaskItem> { it.value.isCompleted }
                .thenByDescending { it.updatedAt },
        )
    }

    val filteredIds = remember(candidates) { candidates.map { it.id }.toSet() }
    val allFilteredSelected = filteredIds.isNotEmpty() && selectedIds.containsAll(filteredIds)

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = MaterialTheme.colorScheme.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = "添加已有待办到「${targetList.value.title}」",
                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )

            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                placeholder = { Text("搜索待办标题、来源清单或 #标签…") },
                singleLine = true,
                leadingIcon = {
                    Icon(
                        painter = painterResource(R.drawable.ic_search),
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                },
                trailingIcon = if (query.isNotEmpty()) {
                    {
                        IconButton(onClick = { query = "" }) {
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
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("android_add_existing_search"),
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.clickable { includeCompleted = !includeCompleted },
                ) {
                    Switch(
                        checked = includeCompleted,
                        onCheckedChange = { includeCompleted = it },
                        modifier = Modifier.testTag("android_add_existing_include_completed"),
                    )
                    Text("显示已完成", style = MaterialTheme.typography.bodySmall)
                }

                TextButton(
                    enabled = filteredIds.isNotEmpty(),
                    onClick = {
                        selectedIds = if (allFilteredSelected) {
                            selectedIds - filteredIds
                        } else {
                            selectedIds + filteredIds
                        }
                    },
                    modifier = Modifier.testTag("android_add_existing_select_all"),
                ) {
                    Text(if (allFilteredSelected) "取消全选" else "全选当前筛选 (${filteredIds.size})")
                }
            }

            if (candidates.isEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(140.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = if (query.isBlank()) "没有可移入的已有待办" else "没有匹配的待办",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            } else {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(300.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    items(candidates, key = { it.id }) { task ->
                        val checked = task.id in selectedIds
                        val sourceLabel = task.value.listId?.let { listTitles[it] } ?: "收集箱"
                        val dueLabel = TodoDateUtils.formatDueDisplay(task.value.dueDateKey, today)?.label
                        val meta = listOfNotNull(sourceLabel, dueLabel).joinToString(" · ")
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = if (checked) {
                                MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.25f)
                            } else {
                                MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.35f)
                            },
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .clickable {
                                    selectedIds = if (checked) selectedIds - task.id else selectedIds + task.id
                                }
                                .testTag("android_add_existing_row_${task.id}"),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 6.dp),
                            ) {
                                Checkbox(
                                    checked = checked,
                                    onCheckedChange = { next ->
                                        selectedIds = if (next) selectedIds + task.id else selectedIds - task.id
                                    },
                                )
                                Column(
                                    modifier = Modifier
                                        .weight(1f)
                                        .padding(end = 8.dp),
                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Text(
                                        text = task.value.title,
                                        style = MaterialTheme.typography.bodyMedium.copy(
                                            textDecoration = if (task.value.isCompleted) TextDecoration.LineThrough else TextDecoration.None,
                                        ),
                                        color = if (task.value.isCompleted) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = meta,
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

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = onDismiss) {
                    Text("取消")
                }
                Spacer(Modifier.width(8.dp))
                Button(
                    enabled = selectedIds.isNotEmpty(),
                    onClick = { onConfirmMove(selectedIds) },
                    modifier = Modifier.testTag("android_add_existing_confirm"),
                ) {
                    Text("移入清单 (${selectedIds.size})")
                }
            }
        }
    }
}

private fun checkNotificationPermission(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
    return ContextCompat.checkSelfPermission(
        context,
        Manifest.permission.POST_NOTIFICATIONS,
    ) == PackageManager.PERMISSION_GRANTED
}

private fun openAppDetailsSettings(context: Context) {
    runCatching {
        context.startActivity(
            Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.fromParts("package", context.packageName, null),
            ),
        )
    }
}

private fun openNotificationSettings(context: Context) {
    val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
        }
    } else {
        Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", context.packageName, null),
        )
    }
    runCatching {
        context.startActivity(intent)
    }.onFailure {
        openAppDetailsSettings(context)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun MyDaySuggestionsSheet(
    tasks: List<TodoTaskItem>,
    lists: List<TodoListItem>,
    today: LocalDate,
    myDayDisplayMode: MyDayDisplayMode = MyDayDisplayMode.INCLUDE_OVERDUE,
    onDismiss: () -> Unit,
    onAddToMyDay: (TodoTaskItem) -> Unit,
) {
    val listTitles = remember(lists) { lists.associate { it.id to it.value.title } }
    val candidates = remember(tasks, today, myDayDisplayMode) {
        tasks.filter { !it.value.isCompleted && !it.value.matchesMyDayMode(myDayDisplayMode, today) }
    }
    val importantSuggestions = remember(candidates) {
        candidates.filter { it.value.isImportant }
    }
    val upcomingSuggestions = remember(candidates) {
        candidates.filter { !it.value.isImportant && it.value.dueDateKey != null }
            .sortedBy { it.value.dueDateKey ?: "9999-99-99" }
    }
    val otherSuggestions = remember(candidates) {
        candidates.filter { !it.value.isImportant && it.value.dueDateKey == null }.take(15)
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = MaterialTheme.colorScheme.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "今日建议",
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                )
                TextButton(onClick = onDismiss) {
                    Text("完成")
                }
            }

            if (candidates.isEmpty()) {
                Text(
                    text = if (myDayDisplayMode == MyDayDisplayMode.MANUAL_ONLY) {
                        "其余未完成的待办都已经在你的「我的一天」中。"
                    } else {
                        "其余未完成的待办都已经在你的「我的一天」或今日到期清单中。"
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(vertical = 16.dp),
                )
            } else {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(360.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (importantSuggestions.isNotEmpty()) {
                        item(key = "header_important") {
                            Text(
                                text = "重要待办",
                                style = MaterialTheme.typography.labelLarge,
                                color = MaterialTheme.colorScheme.primary,
                            )
                        }
                        items(importantSuggestions, key = { "imp_${it.id}" }) { task ->
                            SuggestionRowCard(
                                task = task,
                                listTitle = task.value.listId?.let { listTitles[it] },
                                today = today,
                                onAdd = { onAddToMyDay(task) },
                            )
                        }
                    }
                    if (upcomingSuggestions.isNotEmpty()) {
                        item(key = "header_upcoming") {
                            Text(
                                text = "即将到期",
                                style = MaterialTheme.typography.labelLarge,
                                color = MaterialTheme.colorScheme.primary,
                            )
                        }
                        items(upcomingSuggestions, key = { "upc_${it.id}" }) { task ->
                            SuggestionRowCard(
                                task = task,
                                listTitle = task.value.listId?.let { listTitles[it] },
                                today = today,
                                onAdd = { onAddToMyDay(task) },
                            )
                        }
                    }
                    if (otherSuggestions.isNotEmpty()) {
                        item(key = "header_other") {
                            Text(
                                text = "最近添加",
                                style = MaterialTheme.typography.labelLarge,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        items(otherSuggestions, key = { "oth_${it.id}" }) { task ->
                            SuggestionRowCard(
                                task = task,
                                listTitle = task.value.listId?.let { listTitles[it] },
                                today = today,
                                onAdd = { onAddToMyDay(task) },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SuggestionRowCard(
    task: TodoTaskItem,
    listTitle: String?,
    today: LocalDate,
    onAdd: () -> Unit,
) {
    val dueDisplay = remember(task.value.dueDateKey, today) {
        TodoDateUtils.formatDueDisplay(task.value.dueDateKey, today)
    }
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = task.value.title,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                val meta = listOfNotNull(dueDisplay?.label, listTitle).joinToString(" · ")
                if (meta.isNotEmpty()) {
                    Text(
                        text = meta,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            IconButton(onClick = onAdd) {
                Icon(
                    painter = painterResource(R.drawable.ic_add),
                    contentDescription = "加入我的一天",
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.size(20.dp),
                )
            }
        }
    }
}

private object AvatarBitmapCache {
    val cache = LruCache<String, ImageBitmap>(64)
}

@Composable
internal fun rememberAvatarBitmap(rawAvatarUrl: String?): ImageBitmap? {
    val avatarUrl = rawAvatarUrl?.trim()?.takeIf { it.isNotEmpty() }
    var bitmap by remember(avatarUrl) {
        mutableStateOf(avatarUrl?.let { AvatarBitmapCache.cache.get(it) })
    }

    LaunchedEffect(avatarUrl) {
        if (avatarUrl == null) {
            bitmap = null
            return@LaunchedEffect
        }
        val cached = AvatarBitmapCache.cache.get(avatarUrl)
        if (cached != null) {
            bitmap = cached
            return@LaunchedEffect
        }
        val loaded = withContext(Dispatchers.IO) {
            fetchAndDecodeAvatar(avatarUrl)
        }
        if (loaded != null) {
            AvatarBitmapCache.cache.put(avatarUrl, loaded)
            bitmap = loaded
        }
    }

    return bitmap
}

@Composable
internal fun AccountAvatar(
    authSnapshot: AuthSnapshot,
    tint: Color,
    size: Dp = 36.dp,
) {
    val avatarUrl = authSnapshot.avatarUrl?.takeIf {
        authSnapshot.status != AuthStatus.GUEST && it.isNotBlank()
    }
    val bitmap = rememberAvatarBitmap(avatarUrl)

    val initial = if (authSnapshot.status != AuthStatus.GUEST) {
        authSnapshot.displayName?.trim()?.firstOrNull()?.uppercaseChar()?.toString()
    } else {
        null
    }

    Box(
        modifier = Modifier
            .size(size)
            .clip(CircleShape)
            .background(tint.copy(alpha = 0.14f)),
        contentAlignment = Alignment.Center,
    ) {
        val loadedBitmap = bitmap
        if (loadedBitmap != null) {
            Image(
                bitmap = loadedBitmap,
                contentDescription = authSnapshot.displayName ?: "账号头像",
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else if (!initial.isNullOrBlank()) {
            Text(
                text = initial,
                color = tint,
                fontSize = (size.value * 0.42f).sp,
                fontWeight = FontWeight.SemiBold,
            )
        } else {
            Icon(
                painter = painterResource(R.drawable.ic_cloud),
                contentDescription = "同步与账号",
                tint = tint,
                modifier = Modifier.size(size * 0.55f),
            )
        }
    }
}

private fun isLoopbackHost(host: String): Boolean {
    val lower = host.lowercase()
    return lower == "localhost" ||
        lower == "127.0.0.1" ||
        lower == "::1" ||
        lower == "[::1]" ||
        lower.endsWith(".localhost")
}

private fun isValidAvatarUrl(url: URL): Boolean {
    if (!url.userInfo.isNullOrEmpty()) return false
    val scheme = url.protocol?.lowercase() ?: return false
    val host = url.host?.lowercase()?.takeIf { it.isNotEmpty() } ?: return false
    if (scheme == "https") return true
    if (scheme == "http") {
        val authHost = runCatching { URL(TodoConfig.AUTH_ORIGIN).host }.getOrNull() ?: return false
        return isLoopbackHost(authHost) && isLoopbackHost(host)
    }
    return false
}

private fun fetchAndDecodeAvatar(rawUrl: String): ImageBitmap? = runCatching {
    var currentUrl = URL(rawUrl)
    if (!isValidAvatarUrl(currentUrl)) return@runCatching null
    val redirectCodes = setOf(301, 302, 303, 307, 308)
    for (hop in 0..3) {
        val conn = (currentUrl.openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            instanceFollowRedirects = false
            connectTimeout = 8_000
            readTimeout = 8_000
        }
        try {
            val code = conn.responseCode
            if (code in redirectCodes) {
                if (hop == 3) return@runCatching null
                val location = conn.getHeaderField("Location")?.trim()?.takeIf { it.isNotEmpty() }
                    ?: return@runCatching null
                val nextUrl = URL(currentUrl, location)
                if (!isValidAvatarUrl(nextUrl)) return@runCatching null
                currentUrl = nextUrl
                continue
            }
            if (code !in 200..299) return@runCatching null
            val maxBytes = 2 * 1024 * 1024
            val out = ByteArrayOutputStream()
            val buf = ByteArray(8192)
            var total = 0
            conn.inputStream.use { input ->
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    total += read
                    if (total > maxBytes) return@runCatching null
                    out.write(buf, 0, read)
                }
            }
            val bytes = out.toByteArray()
            val boundsOptions = BitmapFactory.Options().apply {
                inJustDecodeBounds = true
            }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, boundsOptions)
            val width = boundsOptions.outWidth
            val height = boundsOptions.outHeight
            if (width <= 0 || height <= 0) return@runCatching null
            var inSampleSize = 1
            val halfHeight = height / 2
            val halfWidth = width / 2
            while (halfHeight / inSampleSize >= 128 && halfWidth / inSampleSize >= 128) {
                inSampleSize *= 2
            }
            val decodeOptions = BitmapFactory.Options().apply {
                this.inSampleSize = inSampleSize
            }
            return@runCatching BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOptions)?.asImageBitmap()
        } finally {
            conn.disconnect()
        }
    }
    null
}.getOrNull()

private fun formatAndroidStorageBytes(bytes: Long): String {
    val clamped = bytes.coerceAtLeast(0L)
    if (clamped < 1024L) return "$clamped B"
    val kb = clamped.toDouble() / 1024.0
    if (kb < 1024.0) return String.format(java.util.Locale.US, "%.0f KB", kb)
    val mb = kb / 1024.0
    if (mb < 1024.0) {
        return String.format(java.util.Locale.US, if (mb >= 100.0) "%.0f MB" else "%.1f MB", mb)
    }
    val gb = mb / 1024.0
    return String.format(java.util.Locale.US, "%.1f GB", gb)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TaskActionsBottomSheet(
    task: TodoTaskItem,
    lists: List<TodoListItem>,
    today: LocalDate,
    onDismiss: () -> Unit,
    onToggleComplete: () -> Unit,
    onToggleImportant: () -> Unit,
    onToggleMyDay: () -> Unit,
    onSetDueDate: (String?) -> Unit,
    onMoveToList: (String?) -> Unit,
    onDelete: () -> Unit,
    onEnterMultiSelect: () -> Unit = {},
) {
    var showMovePicker by remember(task.id) { mutableStateOf(false) }
    val inMyDay = task.value.isInMyDay(today)
    val completed = task.value.isCompleted
    val important = task.value.isImportant
    val todayKey = TodoDateUtils.todayKey(today)
    val tomorrowKey = TodoDateUtils.tomorrowKey(today)

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = MaterialTheme.colorScheme.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = if (showMovePicker) "移动到清单" else task.value.title,
                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(bottom = 8.dp),
            )

            if (!showMovePicker) {
                TextButton(
                    onClick = onToggleComplete,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = if (completed) "标为未完成" else "标记完成",
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                TextButton(
                    onClick = onToggleImportant,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = if (important) "取消重要" else "标为重要",
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                TextButton(
                    onClick = onToggleMyDay,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = if (inMyDay) "移出「我的一天」" else "加入「我的一天」",
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                HorizontalDivider(modifier = Modifier.padding(vertical = 4.dp))
                TextButton(
                    onClick = { onSetDueDate(todayKey) },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = "设为今天到期",
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                TextButton(
                    onClick = { onSetDueDate(tomorrowKey) },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = "设为明天到期",
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                if (task.value.dueDateKey != null) {
                    TextButton(
                        onClick = { onSetDueDate(null) },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = "清除截止日期",
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
                HorizontalDivider(modifier = Modifier.padding(vertical = 4.dp))
                TextButton(
                    onClick = { showMovePicker = true },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = "移动到清单…",
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                HorizontalDivider(modifier = Modifier.padding(vertical = 4.dp))
                TextButton(
                    onClick = onEnterMultiSelect,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = "多选待办",
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                HorizontalDivider(modifier = Modifier.padding(vertical = 4.dp))
                TextButton(
                    onClick = onDelete,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = "删除待办",
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            } else {
                TextButton(
                    onClick = { showMovePicker = false },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("← 返回", modifier = Modifier.fillMaxWidth())
                }
                HorizontalDivider(modifier = Modifier.padding(vertical = 4.dp))
                val isInbox = task.value.listId == null
                TextButton(
                    onClick = { onMoveToList(null) },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = if (isInbox) "✓ 收集箱" else "收集箱",
                        fontWeight = if (isInbox) FontWeight.SemiBold else FontWeight.Normal,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                lists.forEach { list ->
                    val selected = task.value.listId == list.id
                    TextButton(
                        onClick = { onMoveToList(list.id) },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = if (selected) "✓ ${list.value.title}" else list.value.title,
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }
        }
    }
}
