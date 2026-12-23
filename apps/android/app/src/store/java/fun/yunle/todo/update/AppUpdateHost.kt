package `fun`.yunle.todo.update

import android.content.Context
import androidx.compose.runtime.Composable
import kotlinx.coroutines.CoroutineScope

class AppUpdateController {
    fun scheduleAutomaticCheckIfDue() {}
    fun onHostResumed(context: Context) {}
}

object AppUpdateHost {
    fun create(context: Context, scope: CoroutineScope): AppUpdateController? = null
}

@Composable
internal fun AppUpdateAboutSection(controller: AppUpdateController?) {
}

@Composable
internal fun AppUpdateDialogHost(
    controller: AppUpdateController?,
    suppressed: Boolean,
) {
}
