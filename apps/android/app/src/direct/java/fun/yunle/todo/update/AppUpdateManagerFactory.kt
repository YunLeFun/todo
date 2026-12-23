package `fun`.yunle.todo.update

import android.content.Context
import `fun`.yunle.todo.BuildConfig
import kotlinx.coroutines.CoroutineScope

object AppUpdateManagerFactory {
    fun create(context: Context, scope: CoroutineScope): AppUpdateManager =
        DirectAppUpdateManager(
            currentVersionCode = BuildConfig.VERSION_CODE,
            currentVersionName = BuildConfig.VERSION_NAME,
            cacheDir = context.cacheDir,
            preferencesStore = SharedPrefsUpdatePreferencesStore(context),
            scope = scope,
        )
}
