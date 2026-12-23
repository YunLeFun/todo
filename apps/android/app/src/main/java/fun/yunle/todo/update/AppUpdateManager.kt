package `fun`.yunle.todo.update

import android.content.Context
import kotlinx.coroutines.flow.StateFlow

interface AppUpdateManager {
    val state: StateFlow<AppUpdateUiState>
    val currentVersionName: String
    val currentVersionCode: Int

    fun scheduleAutomaticCheckIfDue()
    fun checkForUpdates(manual: Boolean)
    fun openAvailableUpdateDialog()
    fun setAutomaticCheckEnabled(enabled: Boolean)
    fun remindLater()
    fun skipAvailableUpdate()
    fun dismissDialog()
    fun clearStatusMessage()
    fun startDownloadAndInstall(context: Context)
    fun cancelDownload()
    fun openUnknownSourcesSettings(context: Context)
    fun onHostResumed(context: Context)
    fun launchReadyInstall(context: Context)
}
