package `fun`.yunle.todo

import android.app.Application
import android.net.Uri
import `fun`.yunle.todo.auth.AuthStatus
import `fun`.yunle.todo.auth.KeystoreAuthSessionStorage
import `fun`.yunle.todo.auth.OAuthClient
import `fun`.yunle.todo.auth.ReauthRequiredException
import `fun`.yunle.todo.auth.SessionSwitchedException
import `fun`.yunle.todo.auth.TodoAuthManager
import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.data.GuestMigrationOutcome
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.local.SqliteTodoLocalStore
import `fun`.yunle.todo.data.shared.HttpSharedListApiClient
import `fun`.yunle.todo.data.shared.SharedListsRepository
import `fun`.yunle.todo.data.sync.HttpTodoApiClient
import `fun`.yunle.todo.data.sync.HttpTodoAttachmentApi
import `fun`.yunle.todo.data.sync.TodoAttachmentManager
import `fun`.yunle.todo.data.sync.TodoSyncEngine
import `fun`.yunle.todo.data.sync.TodoSyncScheduler
import `fun`.yunle.todo.notifications.TodoReminderScheduler
import `fun`.yunle.todo.update.AppUpdateController
import `fun`.yunle.todo.update.AppUpdateHost
import `fun`.yunle.todo.widget.TodoWidgetUpdater
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

data class GuestMigrationPrompt(
    val uid: String,
    val sessionId: String?,
    val listsCount: Int,
    val tasksCount: Int,
)

class TodoApplication : Application() {
    override fun attachBaseContext(base: android.content.Context) {
        super.attachBaseContext(base)
        TodoConfig.initialize(base)
    }

    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var debouncedSyncJob: Job? = null
    private var foregroundResumeSyncJob: Job? = null

    val authManager: TodoAuthManager by lazy {
        TodoAuthManager(
            storage = KeystoreAuthSessionStorage(this),
            oauthClient = OAuthClient(),
            refreshScope = appScope,
        )
    }

    val reminderScheduler: TodoReminderScheduler by lazy {
        TodoReminderScheduler(this)
    }

    val updateManager: AppUpdateController? by lazy {
        AppUpdateHost.create(this, appScope)
    }

    internal val completionSound by lazy { CompletionSound(this) }

    val repository: TodoRepository by lazy {
        val localStore = SqliteTodoLocalStore(this)
        val apiClient = HttpTodoApiClient(
            tokenProvider = { forceRefresh, expectedUid, expectedSessionId ->
                authManager.getAccessToken(
                    forceRefresh = forceRefresh,
                    expectedUid = expectedUid,
                    expectedSessionId = expectedSessionId,
                )
            },
        )
        val syncEngine = TodoSyncEngine(localStore = localStore, apiClient = apiClient)
        lateinit var repoRef: TodoRepository
        val repo = TodoRepository(
            onTaskCompleted = completionSound::onCompleted,
            localStore = localStore,
            syncEngine = syncEngine,
            onDataChanged = {
                appScope.launch {
                    reminderScheduler.reconcile(repoRef.snapshot.value)
                }
                appScope.launch {
                    TodoWidgetUpdater.updateAll(this@TodoApplication)
                }
            },
            onSidebarSyncRequested = {
                TodoSyncScheduler.enqueue(this@TodoApplication, replaceExisting = false, delaySeconds = 15)
                triggerBackgroundSync(debounceMs = 400L, sidebarOnly = true)
            },
            onSyncRequested = {
                TodoSyncScheduler.enqueue(this@TodoApplication, replaceExisting = false)
                triggerBackgroundSync(debounceMs = 400L)
            },
            onReauthRequired = { msg, uid, sessionId ->
                authManager.markReauthRequired(
                    errorMessage = msg,
                    expectedUid = uid,
                    expectedSessionId = sessionId,
                )
            },
            apiClient = apiClient,
        )
        repoRef = repo
        val initialAuth = authManager.snapshot.value
        val savedUid = initialAuth.uid
        if (!savedUid.isNullOrBlank()) {
            repo.setActiveSession(savedUid, initialAuth.sessionId)
        }
        reminderScheduler.reconcile(repo.snapshot.value)
        repo
    }

    val sharedListsRepository: SharedListsRepository by lazy {
        val sharedApiClient = HttpSharedListApiClient(
            tokenProvider = { forceRefresh, expectedUid, expectedSessionId ->
                authManager.getAccessToken(
                    forceRefresh = forceRefresh,
                    expectedUid = expectedUid,
                    expectedSessionId = expectedSessionId,
                )
            },
        )
        val sharedRepo = SharedListsRepository(apiClient = sharedApiClient, onTaskCompleted = completionSound::onCompleted)
        val initialAuth = authManager.snapshot.value
        if (initialAuth.status == AuthStatus.AUTHENTICATED && !initialAuth.uid.isNullOrBlank()) {
            sharedRepo.setSession(initialAuth.uid, initialAuth.sessionId, initialAuth.displayName, initialAuth.avatarUrl)
        }
        appScope.launch {
            authManager.snapshot.collect { snap ->
                val binding = sessionCoordinator.syncSharedSession(snap)
                if (binding != null) {
                    sharedRepo.syncProfileIfNeeded(binding.displayName, binding.avatarUrl)
                }
            }
        }
        sharedRepo
    }

    val attachmentManager: TodoAttachmentManager by lazy {
        val attachmentApi = HttpTodoAttachmentApi(
            tokenProvider = { forceRefresh, expectedUid, expectedSessionId ->
                authManager.getAccessToken(
                    forceRefresh = forceRefresh,
                    expectedUid = expectedUid,
                    expectedSessionId = expectedSessionId,
                )
            },
        )
        val manager = TodoAttachmentManager(
            api = attachmentApi,
            cacheRootDir = File(cacheDir, "todo_attachments/" + TodoConfig.DATABASE_NAME),
        )
        val initialAuth = authManager.snapshot.value
        if (initialAuth.status == AuthStatus.AUTHENTICATED && !initialAuth.uid.isNullOrBlank()) {
            manager.setSession(initialAuth.uid, initialAuth.sessionId)
        }
        manager
    }

    private val sessionCoordinator: TodoSessionCoordinator by lazy {
        TodoSessionCoordinator(
            authManager = authManager,
            repository = repository,
            sharedListsRepository = sharedListsRepository,
            attachmentManager = attachmentManager,
            onCancelPendingSync = {
                debouncedSyncJob?.cancel()
                foregroundResumeSyncJob?.cancel()
                TodoSyncScheduler.cancel(this)
            },
        )
    }

    fun scheduleForegroundResumeSync(debounceMs: Long = 350L) {
        if (authManager.snapshot.value.status != AuthStatus.AUTHENTICATED) return
        foregroundResumeSyncJob?.cancel()
        foregroundResumeSyncJob = appScope.launch {
            if (debounceMs > 0L) {
                delay(debounceMs)
            }
            if (authManager.snapshot.value.status != AuthStatus.AUTHENTICATED) return@launch
            syncOrSchedule()
        }
    }

    fun cancelForegroundResumeSync() {
        foregroundResumeSyncJob?.cancel()
        foregroundResumeSyncJob = null
    }

    fun triggerBackgroundSync(debounceMs: Long = 0L, sidebarOnly: Boolean = false) {
        if (authManager.snapshot.value.status != AuthStatus.AUTHENTICATED) return
        debouncedSyncJob?.cancel()
        debouncedSyncJob = appScope.launch {
            if (debounceMs > 0L) {
                delay(debounceMs)
            }
            if (sidebarOnly && repository.snapshot.value.pendingMutationCount == 0) {
                if (repository.snapshot.value.hasPendingSync) {
                    val result = repository.syncNow()
                    if (result.isSuccess && !repository.snapshot.value.hasPendingSync) {
                        TodoSyncScheduler.cancel(this@TodoApplication)
                    }
                }
            } else {
                syncOrSchedule()
            }
        }
    }

    suspend fun syncOrSchedule() {
        val sharedSession = sessionCoordinator.syncSharedSession(authManager.snapshot.value)
        if (authManager.snapshot.value.status != AuthStatus.AUTHENTICATED) return
        appScope.launch {
            authManager.refreshProfileIfNeeded()
        }
        if (sharedSession != null) {
            appScope.launch {
                sharedListsRepository.syncProfileIfNeeded(sharedSession.displayName, sharedSession.avatarUrl)
                sharedListsRepository.refreshInventory(
                    expectedUid = sharedSession.uid,
                    expectedSessionId = sharedSession.sessionId,
                )
            }
        }
        val result = repository.syncNow()
        val error = result.exceptionOrNull()
        if (
            result.isFailure &&
            error !is ReauthRequiredException &&
            error !is SessionSwitchedException &&
            repository.snapshot.value.hasPendingSync
        ) {
            TodoSyncScheduler.enqueue(this, replaceExisting = true)
        } else if (result.isSuccess && !repository.snapshot.value.hasPendingSync) {
            TodoSyncScheduler.cancel(this)
        }
    }

    fun handleAuthCallback(uri: Uri) {
        appScope.launch {
            if (sessionCoordinator.handleAuthCallback(uri)) {
                syncOrSchedule()
            }
        }
    }

    val pendingGuestMigrationPrompt: StateFlow<GuestMigrationPrompt?>
        get() = sessionCoordinator.pendingGuestMigrationPrompt

    fun dismissGuestMigrationPrompt() {
        sessionCoordinator.dismissGuestMigrationPrompt()
    }

    fun confirmGuestMigrationPrompt(): GuestMigrationOutcome? {
        val outcome = sessionCoordinator.confirmGuestMigrationPrompt()
        if (outcome != null && outcome.totalMigrated > 0) {
            triggerBackgroundSync(debounceMs = 0L)
        }
        return outcome
    }

    fun refreshWidgets() {
        appScope.launch {
            TodoWidgetUpdater.updateAll(this@TodoApplication)
        }
    }

    fun signOut() {
        reminderScheduler.cancelAll()
        sessionCoordinator.signOut()
    }
}

internal class TodoSessionCoordinator(
    private val authManager: TodoAuthManager,
    private val repository: TodoRepository,
    private val sharedListsRepository: SharedListsRepository? = null,
    private val attachmentManager: TodoAttachmentManager? = null,
    private val onCancelPendingSync: () -> Unit = {},
) {
    private val sessionLock = Any()
    private val _pendingGuestMigrationPrompt = MutableStateFlow<GuestMigrationPrompt?>(null)
    val pendingGuestMigrationPrompt: StateFlow<GuestMigrationPrompt?> = _pendingGuestMigrationPrompt.asStateFlow()

    suspend fun handleAuthCallback(uri: Uri): Boolean {
        val previousStatus = authManager.snapshot.value.status
        val result = authManager.completeCallback(uri)
        val snapshot = result.getOrNull() ?: return false
        val uid = snapshot.uid ?: return false
        return synchronized(sessionLock) {
            val activeSnapshot = authManager.snapshot.value
            if (
                activeSnapshot.status == AuthStatus.AUTHENTICATED &&
                activeSnapshot.uid == uid &&
                activeSnapshot.sessionId == snapshot.sessionId
            ) {
                repository.setActiveSession(uid, snapshot.sessionId)
                sharedListsRepository?.setSession(uid, snapshot.sessionId, activeSnapshot.displayName)
                attachmentManager?.setSession(uid, snapshot.sessionId)
                if (previousStatus == AuthStatus.GUEST) {
                    val counts = repository.localGuestMigratableCounts()
                    _pendingGuestMigrationPrompt.value = if (counts.totalCount > 0) {
                        GuestMigrationPrompt(
                            uid = uid,
                            sessionId = snapshot.sessionId,
                            listsCount = counts.listsCount,
                            tasksCount = counts.tasksCount,
                        )
                    } else {
                        null
                    }
                } else {
                    _pendingGuestMigrationPrompt.value = null
                }
                true
            } else {
                false
            }
        }
    }

    fun dismissGuestMigrationPrompt() {
        synchronized(sessionLock) {
            _pendingGuestMigrationPrompt.value = null
        }
    }

    fun confirmGuestMigrationPrompt(): GuestMigrationOutcome? {
        val prompt = synchronized(sessionLock) {
            val current = _pendingGuestMigrationPrompt.value ?: return null
            _pendingGuestMigrationPrompt.value = null
            val activeAuth = authManager.snapshot.value
            val activeRepoUid = repository.snapshot.value.activeUid
            if (
                activeAuth.status != AuthStatus.AUTHENTICATED ||
                activeAuth.uid != current.uid ||
                activeAuth.sessionId != current.sessionId ||
                activeRepoUid != current.uid
            ) {
                return null
            }
            current
        }
        return repository.migrateLocalGuestDataToActiveAccount()
    }

    data class SharedSessionBinding(
        val uid: String,
        val sessionId: String?,
        val displayName: String?,
        val avatarUrl: String?,
    )

    fun syncSharedSession(snapshot: `fun`.yunle.todo.auth.AuthSnapshot): SharedSessionBinding? {
        return synchronized(sessionLock) {
            val uid = snapshot.uid
            if (snapshot.status == AuthStatus.AUTHENTICATED && !uid.isNullOrBlank()) {
                sharedListsRepository?.setSession(uid, snapshot.sessionId, snapshot.displayName, snapshot.avatarUrl)
                attachmentManager?.setSession(uid, snapshot.sessionId)
                SharedSessionBinding(uid, snapshot.sessionId, snapshot.displayName, snapshot.avatarUrl)
            } else {
                sharedListsRepository?.reset()
                attachmentManager?.reset()
                null
            }
        }
    }

    fun signOut() {
        synchronized(sessionLock) {
            onCancelPendingSync()
            _pendingGuestMigrationPrompt.value = null
            authManager.signOut()
            repository.setActiveSession(TodoConfig.LOCAL_UID, null)
            sharedListsRepository?.reset()
            attachmentManager?.reset()
        }
    }
}
