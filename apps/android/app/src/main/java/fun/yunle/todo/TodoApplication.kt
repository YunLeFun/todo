package `fun`.yunle.todo

import android.app.Application
import android.net.Uri
import `fun`.yunle.todo.auth.AuthStatus
import `fun`.yunle.todo.auth.KeystoreAuthSessionStorage
import `fun`.yunle.todo.auth.OAuthClient
import `fun`.yunle.todo.auth.TodoAuthManager
import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.local.SqliteTodoLocalStore
import `fun`.yunle.todo.data.sync.HttpTodoApiClient
import `fun`.yunle.todo.data.sync.TodoSyncEngine
import `fun`.yunle.todo.data.sync.TodoSyncScheduler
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
        val repo = TodoRepository(
            localStore = localStore,
            syncEngine = syncEngine,
            onDataChanged = {
                appScope.launch {
                    TodoWidgetUpdater.updateAll(this@TodoApplication)
                }
            },
            onSyncRequested = {
                TodoSyncScheduler.enqueue(this@TodoApplication, replaceExisting = true)
                triggerBackgroundSync(debounceMs = 400L)
            },
            onReauthRequired = { msg, uid, sessionId ->
                authManager.markReauthRequired(
                    errorMessage = msg,
                    expectedUid = uid,
                    expectedSessionId = sessionId,
                )
            },
        )
        val initialAuth = authManager.snapshot.value
        val savedUid = initialAuth.uid
        if (!savedUid.isNullOrBlank()) {
            repo.setActiveSession(savedUid, initialAuth.sessionId)
        }
        repo
    }

    fun triggerBackgroundSync(debounceMs: Long = 0L) {
        if (authManager.snapshot.value.status != AuthStatus.AUTHENTICATED) return
        TodoSyncScheduler.enqueue(this, replaceExisting = false)
        debouncedSyncJob?.cancel()
        debouncedSyncJob = appScope.launch {
            if (debounceMs > 0L) {
                delay(debounceMs)
            }
            val result = repository.syncNow()
            if (result.isFailure && repository.snapshot.value.pendingMutationCount > 0) {
                TodoSyncScheduler.enqueue(this@TodoApplication, replaceExisting = false)
            }
        }
    }

    fun handleAuthCallback(uri: Uri) {
        appScope.launch {
            val result = authManager.completeCallback(uri)
            result.onSuccess { snapshot ->
                val uid = snapshot.uid ?: return@onSuccess
                repository.setActiveSession(uid, snapshot.sessionId)
                repository.syncNow()
            }
        }
    }

    fun signOut() {
        debouncedSyncJob?.cancel()
        authManager.signOut()
        repository.setActiveSession(TodoConfig.LOCAL_UID, null)
    }
}
