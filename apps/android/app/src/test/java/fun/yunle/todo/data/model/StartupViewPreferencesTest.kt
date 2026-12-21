package `fun`.yunle.todo.data.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

class StartupViewPreferencesTest {
    @Test
    fun parsesOptionsWithTodayFallback() {
        assertEquals(StartupViewOption.TODAY, StartupViewOption.fromKey(null))
        assertEquals(StartupViewOption.TODAY, StartupViewOption.fromKey("unknown"))
        assertEquals(StartupViewOption.LAST, StartupViewOption.fromKey("last"))
        assertEquals(StartupViewOption.OVERVIEW, StartupViewOption.fromKey("overview"))
        assertEquals(StartupViewOption.ALL, StartupViewOption.fromKey("all"))
        assertEquals(StartupViewOption.INBOX, StartupViewOption.fromKey("inbox"))
        assertEquals(StartupViewOption.IMPORTANT, StartupViewOption.fromKey("important"))
        assertEquals(StartupViewOption.PLANNED, StartupViewOption.fromKey("planned"))
    }

    @Test
    fun isolatesLastViewKeyByServerAndPartition() {
        val officialA = StartupViewResolver.lastViewPrefKey("uid-a", serverOrigin = null)
        val officialB = StartupViewResolver.lastViewPrefKey("uid-b", serverOrigin = null)
        val selfA = StartupViewResolver.lastViewPrefKey("uid-a", serverOrigin = "https://self.example")
        assertNotEquals(officialA, officialB)
        assertNotEquals(officialA, selfA)
    }

    @Test
    fun resolvesFixedOptionsAndOverview() {
        assertEquals(
            ResolvedStartupView("inbox", showListsOverview = false, pendingSharedListId = null),
            StartupViewResolver.resolve(
                option = StartupViewOption.INBOX,
                lastViewKey = "list:work",
                validListIds = setOf("work"),
                isAuthenticated = true,
            ),
        )
        assertEquals(
            ResolvedStartupView("today", showListsOverview = true, pendingSharedListId = null),
            StartupViewResolver.resolve(
                option = StartupViewOption.OVERVIEW,
                lastViewKey = null,
                validListIds = emptySet(),
                isAuthenticated = false,
            ),
        )
    }

    @Test
    fun resolvesLastViewSafelyWithFallbacks() {
        val valid = setOf("work")

        assertEquals(
            ResolvedStartupView("today", showListsOverview = true),
            StartupViewResolver.resolve(StartupViewOption.LAST, "overview", valid, isAuthenticated = false),
        )
        assertEquals(
            ResolvedStartupView("planned", showListsOverview = false),
            StartupViewResolver.resolve(StartupViewOption.LAST, "planned", valid, isAuthenticated = false),
        )
        assertEquals(
            ResolvedStartupView("list:work", showListsOverview = false),
            StartupViewResolver.resolve(StartupViewOption.LAST, "list:WORK", valid, isAuthenticated = false),
        )
        assertEquals(
            ResolvedStartupView("today", showListsOverview = false),
            StartupViewResolver.resolve(StartupViewOption.LAST, "list:deleted", valid, isAuthenticated = true),
        )
        assertEquals(
            ResolvedStartupView("today", showListsOverview = false, pendingSharedListId = "shared-1"),
            StartupViewResolver.resolve(StartupViewOption.LAST, "shared:shared-1", valid, isAuthenticated = true),
        )
        val guestShared = StartupViewResolver.resolve(StartupViewOption.LAST, "shared:shared-1", valid, isAuthenticated = false)
        assertEquals("today", guestShared.filterKey)
        assertNull(guestShared.pendingSharedListId)
    }

    @Test
    fun parsesMyDayDisplayModeWithIncludeOverdueFallback() {
        assertEquals(MyDayDisplayMode.INCLUDE_OVERDUE, MyDayDisplayMode.fromKey(null))
        assertEquals(MyDayDisplayMode.INCLUDE_OVERDUE, MyDayDisplayMode.fromKey("unknown"))
        assertEquals(MyDayDisplayMode.INCLUDE_OVERDUE, MyDayDisplayMode.fromKey("includeOverdue"))
        assertEquals(MyDayDisplayMode.TODAY_ONLY, MyDayDisplayMode.fromKey("todayOnly"))
        assertEquals(MyDayDisplayMode.MANUAL_ONLY, MyDayDisplayMode.fromKey("manualOnly"))
    }
}
