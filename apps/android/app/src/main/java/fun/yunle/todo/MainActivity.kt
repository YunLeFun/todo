package `fun`.yunle.todo

import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.remember
import `fun`.yunle.todo.ui.ProvideTagColors
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import `fun`.yunle.auth.AuthRedirect
import `fun`.yunle.auth.YunleAuthBrowser
import `fun`.yunle.todo.auth.AuthStatus
import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.data.shared.SharedInviteTokenParser
import `fun`.yunle.todo.ui.TodoHomeScreen
import `fun`.yunle.todo.ui.theme.TodoTheme

class MainActivity : ComponentActivity() {
    private var requestedTaskId by mutableStateOf<String?>(null)
    private var requestedFilterKey by mutableStateOf<String?>(null)
    private var requestedSharedInviteInput by mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()

        val app = application as TodoApplication
        handleIncomingIntent(intent, app)
        app.updateManager?.scheduleAutomaticCheckIfDue()

        setContent {
            TodoTheme {
                val snapshot = app.repository.snapshot.collectAsState()
                val activeUid by remember(snapshot) { derivedStateOf { snapshot.value.activeUid } }
                ProvideTagColors(activeUid) {
                    TodoHomeScreen(
                        repository = app.repository,
                        snapshotState = snapshot,
                        authManager = app.authManager,
                        sharedListsRepository = app.sharedListsRepository,
                        attachmentManager = app.attachmentManager,
                        updateManager = app.updateManager,
                        pendingGuestMigrationPrompt = app.pendingGuestMigrationPrompt,
                        initialTaskId = requestedTaskId,
                        onConsumedInitialTask = { requestedTaskId = null },
                        initialFilterKey = requestedFilterKey,
                        onConsumedInitialFilter = { requestedFilterKey = null },
                        initialSharedInviteInput = requestedSharedInviteInput,
                        onConsumedInitialSharedInvite = { requestedSharedInviteInput = null },
                        onStartLogin = { switchAccount ->
                            app.authManager.launchCustomTab(this, switchAccount = switchAccount)
                        },
                        onConfirmGuestMigration = {
                            app.confirmGuestMigrationPrompt()
                        },
                        onDismissGuestMigration = {
                            app.dismissGuestMigrationPrompt()
                        },
                        onSyncNow = {
                            app.triggerBackgroundSync(debounceMs = 0L)
                        },
                        onSignOut = {
                            app.signOut()
                        },
                    )
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        val app = application as TodoApplication
        app.refreshWidgets()
        app.updateManager?.onHostResumed(this)
        if (app.authManager.snapshot.value.status == AuthStatus.AUTHENTICATED) {
            app.triggerBackgroundSync(debounceMs = 0L)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent, application as TodoApplication)
    }

    private fun handleIncomingIntent(intent: Intent?, app: TodoApplication) {
        val callbackUri = YunleAuthBrowser.extractCallbackUri(
            intent = intent,
            redirect = AuthRedirect.CustomScheme(TodoConfig.CALLBACK_SCHEME, TodoConfig.CALLBACK_PATH),
        )
        if (callbackUri != null) {
            app.handleAuthCallback(callbackUri)
            return
        }
        intent?.getStringExtra(EXTRA_FILTER_KEY)?.takeIf { it.isNotBlank() }?.let { filterKey ->
            requestedFilterKey = filterKey
        }
        intent?.getStringExtra(EXTRA_TASK_ID)?.takeIf { it.isNotBlank() }?.let { taskId ->
            requestedTaskId = taskId
        }
        val uri = intent?.data
        if (uri != null) {
            val extractedToken = SharedInviteTokenParser.extractTokenFromUri(uri.toString())
            if (extractedToken != null) {
                requestedSharedInviteInput = extractedToken
            }
        }
    }

    companion object {
        const val EXTRA_TASK_ID = "extra_task_id"
        const val EXTRA_FILTER_KEY = "extra_filter_key"
    }
}
