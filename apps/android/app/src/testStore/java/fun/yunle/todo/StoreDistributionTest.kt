package `fun`.yunle.todo

import android.content.pm.PackageManager
import `fun`.yunle.todo.update.AppUpdateManagerFactory
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class StoreDistributionTest {
    @Test
    fun storeFlavorDisablesSelfUpdaterAndOmitsInstallPermission() {
        val context = RuntimeEnvironment.getApplication()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)

        assertEquals("store", BuildConfig.DISTRIBUTION_CHANNEL)
        assertFalse(BuildConfig.SELF_UPDATE_ENABLED)
        assertNull(AppUpdateManagerFactory.create(context, scope))

        @Suppress("DEPRECATION")
        val pkgInfo = context.packageManager.getPackageInfo(
            context.packageName,
            PackageManager.GET_PERMISSIONS,
        )
        val requested = pkgInfo.requestedPermissions?.toSet().orEmpty()
        assertFalse(
            "store flavor must not request REQUEST_INSTALL_PACKAGES",
            requested.contains("android.permission.REQUEST_INSTALL_PACKAGES"),
        )
    }
}
