package `fun`.yunle.todo

import android.content.pm.PackageManager
import `fun`.yunle.todo.update.AppUpdateHost
import `fun`.yunle.updater.AppUpdateParser
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AppUpdateTest {
    @Test
    fun directFlavorUsesTodoUpdaterConfigAndDeclaresInstallPermission() {
        val context = RuntimeEnvironment.getApplication()
        val scope = CoroutineScope(SupervisorJob())

        assertEquals("direct", BuildConfig.DISTRIBUTION_CHANNEL)
        assertTrue(BuildConfig.SELF_UPDATE_ENABLED)

        val config = AppUpdateHost.config
        assertEquals("云待办", config.appName)
        assertEquals("YunLeFun/todo", config.githubRepo)
        assertEquals("yunle-todo", config.apkAssetPrefix)
        assertEquals("https://dl.yunle.fun/todo/android-latest.json", config.manifestUrl)
        assertEquals("yunle_todo_update_prefs", config.prefsName)
        assertEquals("YunTodo-Android", config.userAgentPrefix)

        assertTrue(AppUpdateParser.isTrustedUpdateUrl(config.manifestUrl))
        assertFalse(AppUpdateParser.isTrustedUpdateUrl("https://downloads.yunle.fun/todo/android-latest.json"))
        assertFalse(AppUpdateParser.isTrustedUpdateUrl("https://assets.yunle.fun/todo/android-latest.json"))

        assertNotNull(AppUpdateHost.create(context, scope))

        @Suppress("DEPRECATION")
        val pkgInfo = context.packageManager.getPackageInfo(
            context.packageName,
            PackageManager.GET_PERMISSIONS,
        )
        val requested = pkgInfo.requestedPermissions?.toSet().orEmpty()
        assertTrue(
            "direct flavor must request REQUEST_INSTALL_PACKAGES",
            requested.contains("android.permission.REQUEST_INSTALL_PACKAGES"),
        )
    }
}
