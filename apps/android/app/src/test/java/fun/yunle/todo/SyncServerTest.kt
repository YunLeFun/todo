package `fun`.yunle.todo

import `fun`.yunle.todo.config.SyncServer
import `fun`.yunle.todo.config.TodoConfig
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SyncServerTest {
    @Test
    fun pendingSelectionDoesNotRetargetRunningSession() {
        val context = RuntimeEnvironment.getApplication()
        val original = TodoConfig.DATABASE_NAME
        val a = "https://a.example"
        val b = "https://b.example"
        try {
            SyncServer.save(context, a)
            assertEquals(original, TodoConfig.DATABASE_NAME)
            TodoConfig.initialize(context)
            val first = TodoConfig.DATABASE_NAME
            assertNotEquals(original, first)
            assertEquals(a, TodoConfig.AUTH_ORIGIN)
            assertEquals(a, TodoConfig.TODO_RESOURCE)
            assertEquals("$a/api/auth/account", TodoConfig.ACCOUNT_MANAGEMENT_URL)
            SyncServer.save(context, b)
            assertEquals(a, TodoConfig.API_ORIGIN)
            TodoConfig.initialize(context)
            assertNotEquals(first, TodoConfig.DATABASE_NAME)
            SyncServer.save(context, a)
            TodoConfig.initialize(context)
            assertEquals(first, TodoConfig.DATABASE_NAME)
        } finally {
            SyncServer.save(context, null)
            TodoConfig.initialize(context)
        }
        assertEquals(original, TodoConfig.DATABASE_NAME)
    }

    @Test
    fun onlyAcceptsHttpsOrigins() {
        assertEquals("https://nas.example", SyncServer.normalize(" https://NAS.example:443/ "))
        assertEquals("https://nas.example:8443", SyncServer.normalize("https://nas.example:8443"))
        listOf("http://nas", "https://user@nas", "https://nas/api", "https://nas#x", "https://nas?x", "https://nas:65536")
            .forEach { assertNull(SyncServer.normalize(it)) }
    }
}
