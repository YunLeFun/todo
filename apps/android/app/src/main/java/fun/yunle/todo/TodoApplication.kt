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
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.local.SqliteTodoLocalStore
import `fun`.yunle.todo.data.sync.HttpTodoApiClient
import `fun`.yunle.todo.data.sync.TodoSyncEngine
import `fun`.yunle.todo.data.sync.TodoSyncScheduler
import `fun`.yunle.todo.notifications.TodoReminderScheduler
import `fun`.yunle.todo.widget.TodoWidgetUpdater
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

class TodoApplication : Application() {
    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var debouncedSyncJob: Job? = null

    val authManager: TodoAuthManager by lazy {
        TodoAuthManager(
            storage = KeystoreAuthSessionStorage(this),
            oauthClient = OAuthClient(),
        )
    }

    val reminderScheduler: TodoReminderScheduler by lazy {
        TodoReminderScheduler(this)
    }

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
            localStore = localStore,
            syncEngine = syncEngine,
            onDataChanged = {
                appScope.launch {
                    TodoWidgetUpdater.updateAll(this@TodoApplication)
                    reminderScheduler.reconcile(repoRef.snapshot.value)
                }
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

    private val sessionCoordinator: TodoSessionCoordinator by lazy {
        TodoSessionCoordinator(
            authManager = authManager,
            repository = repository,
            onCancelPendingSync = {
                debouncedSyncJob?.cancel()
                TodoSyncScheduler.cancel(this)
            },
        )
    }

    fun triggerBackgroundSync(debounceMs: Long = 0L) {
        if (authManager.snapshot.value.status != AuthStatus.AUTHENTICATED) return
        debouncedSyncJob?.cancel()
        debouncedSyncJob = appScope.launch {
            if (debounceMs > 0L) {
                delay(debounceMs)
            }
            syncOrSchedule()
        }
    }

    suspend fun syncOrSchedule() {
        if (authManager.snapshot.value.status != AuthStatus.AUTHENTICATED) return
        appScope.launch {
            authManager.refreshProfileIfNeeded()
        }
        val result = repository.syncNow()
        val error = result.exceptionOrNull()
        if (
            result.isFailure &&
            error !is ReauthRequiredException &&
            error !is SessionSwitchedException &&
            repository.snapshot.value.pendingMutationCount > 0
        ) {
            TodoSyncScheduler.enqueue(this, replaceExisting = true)
        } else if (result.isSuccess && repository.snapshot.value.pendingMutationCount == 0) {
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

    fun signOut() {
        reminderScheduler.cancelAll()
        sessionCoordinator.signOut()
    }
}

internal class TodoSessionCoordinator(
    private val authManager: TodoAuthManager,
    private val repository: TodoRepository,
    private val onCancelPendingSync: () -> Unit = {},
) {
    private val sessionLock = Any()

    suspend fun handleAuthCallback(uri: Uri): Boolean {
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
                true
            } else {
                false
            }
        }
    }

    fun signOut() {
        synchronized(sessionLock) {
            onCancelPendingSync()
            authManager.signOut()
            repository.setActiveSession(TodoConfig.LOCAL_UID, null)
        }
    }
}
