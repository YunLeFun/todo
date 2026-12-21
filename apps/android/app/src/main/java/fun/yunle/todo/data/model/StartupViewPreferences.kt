package `fun`.yunle.todo.data.model

import android.content.SharedPreferences
import `fun`.yunle.todo.config.TodoConfig
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

enum class MyDayDisplayMode(
    val key: String,
    val label: String,
    val shortLabel: String,
    val description: String,
) {
    INCLUDE_OVERDUE(
        key = "includeOverdue",
        label = "手动 + 今日 + 逾期",
        shortLabel = "手动 + 今日 + 逾期",
        description = "手动加入、今天到期与已逾期（默认）",
    ),
    TODAY_ONLY(
        key = "todayOnly",
        label = "手动 + 仅今日到期",
        shortLabel = "手动 + 仅今日到期",
        description = "手动加入与今天到期（不含历史逾期）",
    ),
    MANUAL_ONLY(
        key = "manualOnly",
        label = "仅手动加入",
        shortLabel = "仅手动加入",
        description = "仅显示手动加入「我的一天」的待办",
    ),
    ;

    companion object {
        fun fromKey(raw: String?): MyDayDisplayMode {
            val normalized = raw?.trim().orEmpty()
            return entries.firstOrNull { it.key == normalized } ?: INCLUDE_OVERDUE
        }
    }
}

enum class StartupViewOption(val key: String, val label: String) {
    TODAY("today", "我的一天"),
    LAST("last", "上次打开的视图"),
    OVERVIEW("overview", "清单总览"),
    ALL("all", "全部待办"),
    INBOX("inbox", "收集箱"),
    IMPORTANT("important", "重要"),
    PLANNED("planned", "计划中"),
    ;

    companion object {
        fun fromKey(raw: String?): StartupViewOption {
            val normalized = raw?.trim().orEmpty()
            return entries.firstOrNull { it.key == normalized } ?: TODAY
        }
    }
}

data class ResolvedStartupView(
    val filterKey: String,
    val showListsOverview: Boolean,
    val pendingSharedListId: String? = null,
)

object StartupViewResolver {
    private val SMART_KEYS = setOf("today", "important", "planned", "inbox", "all")

    fun lastViewPrefKey(uid: String, serverOrigin: String? = TodoConfig.activeServer): String {
        val serverPart = serverOrigin?.trim()?.takeIf { it.isNotEmpty() } ?: "official"
        return "last_view:$serverPart:$uid"
    }

    fun resolve(
        option: StartupViewOption,
        lastViewKey: String?,
        validListIds: Set<String>,
        isAuthenticated: Boolean,
    ): ResolvedStartupView {
        return when (option) {
            StartupViewOption.TODAY,
            StartupViewOption.ALL,
            StartupViewOption.INBOX,
            StartupViewOption.IMPORTANT,
            StartupViewOption.PLANNED,
            -> ResolvedStartupView(
                filterKey = option.key,
                showListsOverview = false,
            )

            StartupViewOption.OVERVIEW -> ResolvedStartupView(
                filterKey = "today",
                showListsOverview = true,
            )

            StartupViewOption.LAST -> {
                val raw = lastViewKey?.trim().orEmpty()
                when {
                    raw.isEmpty() -> ResolvedStartupView("today", showListsOverview = false)
                    raw == "overview" -> ResolvedStartupView("today", showListsOverview = true)
                    raw in SMART_KEYS -> ResolvedStartupView(raw, showListsOverview = false)
                    raw.startsWith("list:") -> {
                        val listId = raw.removePrefix("list:").trim()
                        val matched = listId.isNotEmpty() && validListIds.any { it.equals(listId, ignoreCase = true) }
                        if (matched) {
                            ResolvedStartupView("list:${listId.lowercase()}", showListsOverview = false)
                        } else {
                            ResolvedStartupView("today", showListsOverview = false)
                        }
                    }

                    raw.startsWith("shared:") -> {
                        val sharedId = raw.removePrefix("shared:").trim()
                        if (isAuthenticated && sharedId.isNotEmpty()) {
                            ResolvedStartupView(
                                filterKey = "today",
                                showListsOverview = false,
                                pendingSharedListId = sharedId,
                            )
                        } else {
                            ResolvedStartupView("today", showListsOverview = false)
                        }
                    }

                    else -> ResolvedStartupView("today", showListsOverview = false)
                }
            }
        }
    }
}

class StartupViewPreferences(
    private val prefs: SharedPreferences,
) {
    fun getOption(): StartupViewOption =
        StartupViewOption.fromKey(prefs.getString(KEY_STARTUP_VIEW, null))

    fun setOption(option: StartupViewOption) {
        prefs.edit().putString(KEY_STARTUP_VIEW, option.key).apply()
    }

    fun getMyDayDisplayMode(): MyDayDisplayMode =
        MyDayDisplayMode.fromKey(prefs.getString(KEY_MYDAY_DISPLAY_MODE, null))

    fun setMyDayDisplayMode(mode: MyDayDisplayMode) {
        prefs.edit().putString(KEY_MYDAY_DISPLAY_MODE, mode.key).apply()
        _myDayModeRevision.value += 1
    }

    fun getLastViewKey(uid: String, serverOrigin: String? = TodoConfig.activeServer): String? =
        prefs.getString(StartupViewResolver.lastViewPrefKey(uid, serverOrigin), null)

    fun setLastViewKey(uid: String, viewKey: String, serverOrigin: String? = TodoConfig.activeServer) {
        val trimmed = viewKey.trim()
        if (trimmed.isEmpty()) return
        prefs.edit().putString(StartupViewResolver.lastViewPrefKey(uid, serverOrigin), trimmed).apply()
    }

    companion object {
        const val PREFS_NAME = "yunle_todo_startup_prefs"
        private const val KEY_STARTUP_VIEW = "startup_view"
        private const val KEY_MYDAY_DISPLAY_MODE = "myday_display_mode"
        private val _myDayModeRevision = MutableStateFlow(0)
        val myDayModeRevision: StateFlow<Int> = _myDayModeRevision.asStateFlow()
    }
}
