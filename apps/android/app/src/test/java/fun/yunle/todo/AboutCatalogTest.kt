package `fun`.yunle.todo

import android.graphics.BitmapFactory
import `fun`.yunle.todo.config.TodoConfig
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AboutCatalogTest {
    private val assets get() = RuntimeEnvironment.getApplication().assets

    private fun bundledItems(file: String): List<JSONObject> {
        val json = assets.open("yunle-support/$file").bufferedReader().use { it.readText() }
        val rows = JSONObject(json).getJSONArray("items")
        return List(rows.length()) { rows.getJSONObject(it) }
    }

    @Test
    fun bothChannelsIncludeOfflineRecommendationsAndArtwork() {
        val works = bundledItems("recommendations.json").filterNot { it.getString("id") == "todo" }
        assertEquals(listOf("yunlefun", "cook", "life"), works.map { it.getString("id") })
        for (item in works) {
            assertTrue(item.getString("websiteURL").startsWith("https://"))
            val id = item.getString("id")
            assets.open("yunle-support/product-$id.png").use {
                assertNotNull(BitmapFactory.decodeStream(it))
            }
        }
    }

    @Test
    fun bothChannelsIncludeOfflineSocialActions() {
        val items = bundledItems("social.json")
        assertEquals(listOf("wechat", "github", "x", "bilibili", "website"), items.map { it.getString("id") })
        assertEquals("云乐坊工作室", items.first().getString("value"))
        assertTrue(items.first().isNull("url"))
        assertTrue(items.drop(1).all { it.getString("url").startsWith("https://") })
    }

    @Test
    fun todoConfigWebActionUrlsBuildExpectedDeepLinksAndRejectBlankOrigin() {
        assertEquals(
            "https://todo.yunle.fun/?action=integrations",
            TodoConfig.webActionUrl("integrations", "https://todo.yunle.fun/"),
        )
        assertEquals(
            "https://todo.yunle.fun/?action=microsoft-import",
            TodoConfig.webActionUrl("microsoft-import", "https://todo.yunle.fun"),
        )
        assertNull(TodoConfig.webActionUrl("integrations", "   "))
        assertEquals("${TodoConfig.WEB_ORIGIN}/?action=integrations", TodoConfig.integrationsUrl())
        assertEquals("${TodoConfig.WEB_ORIGIN}/?action=microsoft-import", TodoConfig.microsoftImportUrl())
    }
}
