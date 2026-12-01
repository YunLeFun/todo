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
            tokenProvider = { forceRefresh ->
                authManager.getAccessToken(forceRefresh = forceRefresh)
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
                triggerBackgroundSync(debounceMs = 400L)
            },
            onReauthRequired = { msg ->
                authManager.markReauthRequired(msg)
            },
        )
        val savedUid = authManager.snapshot.value.uid
        if (!savedUid.isNullOrBlank()) {
            repo.setActiveUid(savedUid)
        }
        repo
    }

    fun triggerBackgroundSync(debounceMs: Long = 0L) {
        if (authManager.snapshot.value.status != AuthStatus.AUTHENTICATED) return
        debouncedSyncJob?.cancel()
        debouncedSyncJob = appScope.launch {
            if (debounceMs > 0L) {
                delay(debounceMs)
            }
            repository.syncNow()
        }
    }

    fun handleAuthCallback(uri: Uri) {
        appScope.launch {
            val result = authManager.completeCallback(uri)
            result.onSuccess { uid ->
                repository.setActiveUid(uid)
                repository.syncNow()
            }
        }
    }

    fun signOut() {
        debouncedSyncJob?.cancel()
        authManager.signOut()
        repository.setActiveUid(TodoConfig.LOCAL_UID)
    }
}
