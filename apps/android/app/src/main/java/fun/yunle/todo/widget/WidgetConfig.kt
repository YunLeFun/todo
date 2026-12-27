package `fun`.yunle.todo.widget

import android.content.Context
import `fun`.yunle.todo.data.model.TodoSortMode
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

enum class WidgetKind(val key: String) {
    LIST("list"),
    MY_DAY("my_day"),
    QUICK_ADD("quick_add"),
    ;

    companion object {
        fun fromKey(key: String?): WidgetKind = entries.firstOrNull { it.key == key } ?: LIST
    }
}

enum class WidgetThemeMode(val key: String, val label: String) {
    SYSTEM("system", "跟随系统"),
    LIGHT("light", "浅色"),
    DARK("dark", "深色"),
    ;

    companion object {
        fun fromKey(key: String?): WidgetThemeMode = entries.firstOrNull { it.key == key } ?: SYSTEM
    }
}

enum class WidgetOpacity(val key: String, val alpha: Float, val label: String) {
    SOLID("solid", 1.0f, "100%"),
    HIGH("high", 0.88f, "88%"),
    MEDIUM("mid", 0.72f, "72%"),
    LOW("low", 0.55f, "55%"),
    ;

    companion object {
        fun fromKey(key: String?): WidgetOpacity = entries.firstOrNull { it.key == key } ?: SOLID
    }
}

enum class MyDayAccentPreset(
    val key: String,
    val label: String,
    val lightHex: Long,
    val darkHex: Long,
) {
    BLUE("blue", "云蓝", 0xFF2563EBL, 0xFF1D4ED8L),
    INDIGO("indigo", "靛青", 0xFF4F46E5L, 0xFF4338CAL),
    TEAL("teal", "青碧", 0xFF0D9488L, 0xFF0F766EL),
    AMBER("amber", "暖琥珀", 0xFFD97706L, 0xFFB45309L),
    ROSE("rose", "玫红", 0xFFE11D48L, 0xFFBE123CL),
    ;

    companion object {
        fun fromKey(key: String?): MyDayAccentPreset = entries.firstOrNull { it.key == key } ?: BLUE
    }
}

data class TodoListWidgetConfig(
    val filterKey: String = "today",
    val showCompleted: Boolean = false,
    val themeMode: WidgetThemeMode = WidgetThemeMode.SYSTEM,
    val opacity: WidgetOpacity = WidgetOpacity.SOLID,
    val sortMode: TodoSortMode = TodoSortMode.DEFAULT,
)

data class MyDayWidgetConfig(
    val showCompleted: Boolean = false,
    val themeMode: WidgetThemeMode = WidgetThemeMode.SYSTEM,
    val opacity: WidgetOpacity = WidgetOpacity.SOLID,
    val accentPreset: MyDayAccentPreset = MyDayAccentPreset.BLUE,
    val sortMode: TodoSortMode = TodoSortMode.DEFAULT,
)

data class QuickAddWidgetConfig(
    val filterKey: String = "today",
    val themeMode: WidgetThemeMode = WidgetThemeMode.SYSTEM,
    val opacity: WidgetOpacity = WidgetOpacity.SOLID,
)

object WidgetPrefsStore {
    private const val PREFS_NAME = "yunle_todo_widget_prefs"

    private val _revision = MutableStateFlow(0L)
    val revision: StateFlow<Long> = _revision.asStateFlow()

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun getListConfig(context: Context, appWidgetId: Int): TodoListWidgetConfig {
        if (appWidgetId <= 0) return TodoListWidgetConfig()
        val p = prefs(context)
        val prefix = "list_${appWidgetId}_"
        return TodoListWidgetConfig(
            filterKey = p.getString("${prefix}filter", "today") ?: "today",
            sortMode = TodoSortMode.fromKey(p.getString("${prefix}sort", null).orEmpty()),
            showCompleted = p.getBoolean("${prefix}show_completed", false),
            themeMode = WidgetThemeMode.fromKey(p.getString("${prefix}theme", null)),
            opacity = WidgetOpacity.fromKey(p.getString("${prefix}opacity", null)),
        )
    }

    fun saveListConfig(context: Context, appWidgetId: Int, config: TodoListWidgetConfig) {
        if (appWidgetId <= 0) return
        val prefix = "list_${appWidgetId}_"
        prefs(context).edit()
            .putString("${prefix}filter", config.filterKey)
            .putString("${prefix}sort", config.sortMode.key)
            .putBoolean("${prefix}show_completed", config.showCompleted)
            .putString("${prefix}theme", config.themeMode.key)
            .putString("${prefix}opacity", config.opacity.key)
            .apply()
        _revision.value += 1L
    }

    fun getMyDayConfig(context: Context, appWidgetId: Int): MyDayWidgetConfig {
        if (appWidgetId <= 0) return MyDayWidgetConfig()
        val p = prefs(context)
        val prefix = "myday_${appWidgetId}_"
        return MyDayWidgetConfig(
            sortMode = TodoSortMode.fromKey(p.getString("${prefix}sort", null).orEmpty()),
            showCompleted = p.getBoolean("${prefix}show_completed", false),
            themeMode = WidgetThemeMode.fromKey(p.getString("${prefix}theme", null)),
            opacity = WidgetOpacity.fromKey(p.getString("${prefix}opacity", null)),
            accentPreset = MyDayAccentPreset.fromKey(p.getString("${prefix}accent", null)),
        )
    }

    fun saveMyDayConfig(context: Context, appWidgetId: Int, config: MyDayWidgetConfig) {
        if (appWidgetId <= 0) return
        val prefix = "myday_${appWidgetId}_"
        prefs(context).edit()
            .putString("${prefix}sort", config.sortMode.key)
            .putBoolean("${prefix}show_completed", config.showCompleted)
            .putString("${prefix}theme", config.themeMode.key)
            .putString("${prefix}opacity", config.opacity.key)
            .putString("${prefix}accent", config.accentPreset.key)
            .apply()
        _revision.value += 1L
    }

    fun getQuickAddConfig(context: Context, appWidgetId: Int): QuickAddWidgetConfig {
        if (appWidgetId <= 0) return QuickAddWidgetConfig()
        val p = prefs(context)
        val prefix = "quickadd_${appWidgetId}_"
        return QuickAddWidgetConfig(
            filterKey = p.getString("${prefix}filter", "today") ?: "today",
            themeMode = WidgetThemeMode.fromKey(p.getString("${prefix}theme", null)),
            opacity = WidgetOpacity.fromKey(p.getString("${prefix}opacity", null)),
        )
    }

    fun saveQuickAddConfig(context: Context, appWidgetId: Int, config: QuickAddWidgetConfig) {
        if (appWidgetId <= 0) return
        val prefix = "quickadd_${appWidgetId}_"
        prefs(context).edit()
            .putString("${prefix}filter", config.filterKey)
            .putString("${prefix}theme", config.themeMode.key)
            .putString("${prefix}opacity", config.opacity.key)
            .apply()
        _revision.value += 1L
    }

    fun clear(context: Context, appWidgetId: Int) {
        if (appWidgetId <= 0) return
        val editor = prefs(context).edit()
        for (prefix in listOf("list_${appWidgetId}_", "myday_${appWidgetId}_", "quickadd_${appWidgetId}_")) {
            editor
                .remove("${prefix}filter")
                .remove("${prefix}sort")
                .remove("${prefix}show_completed")
                .remove("${prefix}theme")
                .remove("${prefix}opacity")
                .remove("${prefix}accent")
        }
        editor.apply()
        TodoWidgetUpdater.clearCache(appWidgetId)
        WidgetRefreshScheduler.cancelForWidgetId(context, appWidgetId)
        _revision.value += 1L
    }
}
