package `fun`.yunle.todo.update

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.BuildConfig
import `fun`.yunle.todo.R
import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.ui.AppUpdateDialog
import `fun`.yunle.updater.AppUpdateConfig
import `fun`.yunle.updater.AppUpdateManager
import `fun`.yunle.updater.DirectAppUpdateManager
import `fun`.yunle.updater.SharedPrefsUpdatePreferencesStore
import kotlinx.coroutines.CoroutineScope

class AppUpdateController(
    val manager: AppUpdateManager,
) {
    fun scheduleAutomaticCheckIfDue() {
        manager.scheduleAutomaticCheckIfDue()
    }

    fun onHostResumed(context: Context) {
        manager.onHostResumed(context)
    }
}

object AppUpdateHost {
    val config: AppUpdateConfig
        get() = AppUpdateConfig(
            appName = "云待办",
            githubRepo = "YunLeFun/todo",
            apkAssetPrefix = "yunle-todo",
            manifestUrl = TodoConfig.UPDATE_MANIFEST_URL,
            prefsName = "yunle_todo_update_prefs",
            userAgentPrefix = "YunTodo-Android",
        )

    fun create(context: Context, scope: CoroutineScope): AppUpdateController? {
        val currentConfig = config
        val manager = DirectAppUpdateManager(
            config = currentConfig,
            currentVersionCode = BuildConfig.VERSION_CODE,
            currentVersionName = BuildConfig.VERSION_NAME,
            cacheDir = context.cacheDir,
            preferencesStore = SharedPrefsUpdatePreferencesStore(context, currentConfig.prefsName),
            scope = scope,
        )
        return AppUpdateController(manager)
    }
}

@Composable
internal fun AppUpdateAboutSection(controller: AppUpdateController?) {
    if (controller == null) return
    val updateManager = controller.manager
    val updateState = updateManager.state.collectAsState().value
    val available = updateState.availableUpdate
    val updateSubtitle = when {
        updateState.checking -> "正在检查更新…"
        available != null -> "发现新版本 v${available.versionName}，点击查看"
        !updateState.statusMessage.isNullOrBlank() -> updateState.statusMessage.orEmpty()
        else -> "点击检查新版本"
    }
    val updateSubtitleColor = when {
        available != null && !updateState.checking -> MaterialTheme.colorScheme.primary
        updateState.statusIsError && !updateState.checking -> MaterialTheme.colorScheme.error
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }

    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = !updateState.checking) {
                if (available != null) {
                    updateManager.openAvailableUpdateDialog()
                } else {
                    updateManager.checkForUpdates(manual = true)
                }
            }
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(
            painter = painterResource(R.drawable.ic_sync),
            contentDescription = null,
            tint = MaterialTheme.colorScheme.primary,
            modifier = Modifier.size(20.dp),
        )
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = "检查更新",
                style = MaterialTheme.typography.bodyMedium,
            )
            Text(
                text = updateSubtitle,
                style = MaterialTheme.typography.bodySmall,
                color = updateSubtitleColor,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (available != null && !updateState.checking) {
            Text(
                text = "更新",
                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.primary,
            )
        }
    }

    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable {
                updateManager.setAutomaticCheckEnabled(!updateState.automaticCheckEnabled)
            }
            .padding(horizontal = 14.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = "自动检查更新",
                style = MaterialTheme.typography.bodyMedium,
            )
            Text(
                text = "每天自动检查一次新版本",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Switch(
            checked = updateState.automaticCheckEnabled,
            onCheckedChange = { enabled ->
                updateManager.setAutomaticCheckEnabled(enabled)
            },
        )
    }
}

@Composable
internal fun AppUpdateDialogHost(
    controller: AppUpdateController?,
    suppressed: Boolean,
) {
    if (controller == null || suppressed) return
    val context = LocalContext.current
    val updateManager = controller.manager
    val updateUiState = updateManager.state.collectAsState().value
    val availableUpdate = updateUiState.availableUpdate ?: return
    if (!updateUiState.showDialog) return

    AppUpdateDialog(
        release = availableUpdate,
        downloadState = updateUiState.downloadState,
        onStartDownload = { updateManager.startDownloadAndInstall(context) },
        onCancelDownload = { updateManager.cancelDownload() },
        onOpenPermissionSettings = { updateManager.openUnknownSourcesSettings(context) },
        onLaunchReadyInstall = { updateManager.launchReadyInstall(context) },
        onOpenBrowser = { url ->
            try {
                context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
            } catch (_: Throwable) {
            }
        },
        onRemindLater = { updateManager.remindLater() },
        onSkipVersion = { updateManager.skipAvailableUpdate() },
        onDismiss = { updateManager.dismissDialog() },
    )
}
