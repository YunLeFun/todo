package `fun`.yunle.todo

import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.ui.YunleAboutCatalog
import `fun`.yunle.todo.ui.YunleSocialKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AboutCatalogTest {
    @Test
    fun appsCatalogExcludesCurrentTodoAppAndUsesHttpsUrls() {
        val works = YunleAboutCatalog.apps(excludingId = "todo")
        assertEquals(listOf("yunlefun", "cook", "life"), works.map { it.id })
        assertFalse(works.any { it.id == "todo" })
        assertTrue(works.all { it.websiteUrl.startsWith("https://") })
    }

    @Test
    fun socialItemsContainWechatCopyAndHttpsLinks() {
        val items = YunleAboutCatalog.socialItems
        assertEquals(5, items.size)

        val wechat = items.first { it.kind == YunleSocialKind.WECHAT_OFFICIAL }
        assertEquals("云乐坊工作室", wechat.value)

        val externalLinks = items.filter { it.kind != YunleSocialKind.WECHAT_OFFICIAL }
        assertEquals(4, externalLinks.size)
        assertTrue(externalLinks.all { it.url?.startsWith("https://") == true })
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
