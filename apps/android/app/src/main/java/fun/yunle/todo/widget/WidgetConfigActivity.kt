package `fun`.yunle.todo.widget

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import `fun`.yunle.todo.R
import `fun`.yunle.todo.TodoApplication
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoUiSnapshot
import `fun`.yunle.todo.data.model.StartupViewPreferences
import `fun`.yunle.todo.data.model.TodoSortMode
import `fun`.yunle.todo.ui.theme.ImportantAmber
import `fun`.yunle.todo.ui.theme.TodoTheme
import kotlinx.coroutines.launch
import java.time.LocalDate

class WidgetConfigActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setResult(RESULT_CANCELED)
        enableEdgeToEdge()

        val appWidgetId = intent?.getIntExtra(
            AppWidgetManager.EXTRA_APPWIDGET_ID,
            AppWidgetManager.INVALID_APPWIDGET_ID,
        ) ?: AppWidgetManager.INVALID_APPWIDGET_ID

        if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) {
            finish()
            return
        }

        val kind = resolveWidgetKind(appWidgetId)
        val repository = (application as TodoApplication).repository
        repository.refreshSnapshot(notifyWidgets = false)

        val initialListConfig = WidgetPrefsStore.getListConfig(this, appWidgetId)
        val initialMyDayConfig = WidgetPrefsStore.getMyDayConfig(this, appWidgetId)
        val initialQuickAddConfig = WidgetPrefsStore.getQuickAddConfig(this, appWidgetId)

        setContent {
            TodoTheme {
                val snapshot by repository.snapshot.collectAsState()
                val scope = rememberCoroutineScope()
                var isSaving by remember { mutableStateOf(false) }

                WidgetConfigScreen(
                    kind = kind,
                    snapshot = snapshot,
                    initialListConfig = initialListConfig,
                    initialMyDayConfig = initialMyDayConfig,
                    initialQuickAddConfig = initialQuickAddConfig,
                    isSaving = isSaving,
                    onCancel = { finish() },
                    onSave = { listCfg, myDayCfg, quickAddCfg ->
                        if (isSaving) return@WidgetConfigScreen
                        isSaving = true
                        when (kind) {
                            WidgetKind.LIST -> WidgetPrefsStore.saveListConfig(this, appWidgetId, listCfg)
                            WidgetKind.MY_DAY -> WidgetPrefsStore.saveMyDayConfig(this, appWidgetId, myDayCfg)
                            WidgetKind.QUICK_ADD -> WidgetPrefsStore.saveQuickAddConfig(this, appWidgetId, quickAddCfg)
                        }
                        scope.launch {
                            TodoWidgetUpdater.updateWidget(this@WidgetConfigActivity, appWidgetId, kind)
                            setResult(
                                RESULT_OK,
                                Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId),
                            )
                            finish()
                        }
                    },
                )
            }
        }
    }

    private fun resolveWidgetKind(appWidgetId: Int): WidgetKind {
        val explicit = intent?.getStringExtra(EXTRA_WIDGET_KIND)
        if (!explicit.isNullOrBlank()) {
            return WidgetKind.fromKey(explicit)
        }
        val providerName = AppWidgetManager.getInstance(this)
            .getAppWidgetInfo(appWidgetId)
            ?.provider
            ?.className
            .orEmpty()
        return when {
            providerName.endsWith("MyDayWidgetReceiver") -> WidgetKind.MY_DAY
            providerName.endsWith("QuickAddWidgetReceiver") -> WidgetKind.QUICK_ADD
            else -> WidgetKind.LIST
        }
    }

    companion object {
        const val EXTRA_WIDGET_KIND = "extra_widget_kind"
    }
}

private data class ListChoice(
    val filterKey: String,
    val title: String,
    val iconRes: Int,
    val accentColor: Color,
    val activeCount: Int,
)

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
private fun WidgetConfigScreen(
    kind: WidgetKind,
    snapshot: TodoUiSnapshot,
    initialListConfig: TodoListWidgetConfig,
    initialMyDayConfig: MyDayWidgetConfig,
    initialQuickAddConfig: QuickAddWidgetConfig,
    isSaving: Boolean,
    onCancel: () -> Unit,
    onSave: (TodoListWidgetConfig, MyDayWidgetConfig, QuickAddWidgetConfig) -> Unit,
) {
    var selectedFilterKey by remember {
        mutableStateOf(
            when (kind) {
                WidgetKind.LIST -> initialListConfig.filterKey
                WidgetKind.MY_DAY -> "today"
                WidgetKind.QUICK_ADD -> initialQuickAddConfig.filterKey
            },
        )
    }
    var sortMode by rememberSaveable {
        mutableStateOf(if (kind == WidgetKind.MY_DAY) initialMyDayConfig.sortMode else initialListConfig.sortMode)
    }
    var showCompleted by remember {
        mutableStateOf(
            when (kind) {
                WidgetKind.LIST -> initialListConfig.showCompleted
                WidgetKind.MY_DAY -> initialMyDayConfig.showCompleted
                WidgetKind.QUICK_ADD -> false
            },
        )
    }
    var themeMode by remember {
        mutableStateOf(
            when (kind) {
                WidgetKind.LIST -> initialListConfig.themeMode
                WidgetKind.MY_DAY -> initialMyDayConfig.themeMode
                WidgetKind.QUICK_ADD -> initialQuickAddConfig.themeMode
            },
        )
    }
    var opacity by remember {
        mutableStateOf(
            when (kind) {
                WidgetKind.LIST -> initialListConfig.opacity
                WidgetKind.MY_DAY -> initialMyDayConfig.opacity
                WidgetKind.QUICK_ADD -> initialQuickAddConfig.opacity
            },
        )
    }
    var accentPreset by remember { mutableStateOf(initialMyDayConfig.accentPreset) }

    val context = LocalContext.current
    val today = LocalDate.now()
    val isDark = isSystemInDarkTheme()
    val modeRevision by StartupViewPreferences.myDayModeRevision.collectAsState()
    val myDayDisplayMode = remember(context, modeRevision) {
        StartupViewPreferences(
            context.getSharedPreferences(StartupViewPreferences.PREFS_NAME, Context.MODE_PRIVATE),
        ).getMyDayDisplayMode()
    }
    val listChoices = remember(snapshot, today, isDark, myDayDisplayMode) {
        val activeTasks = snapshot.tasks.filter { !it.value.isCompleted }
        val countsByList = activeTasks.mapNotNull { it.value.listId }.groupingBy { it }.eachCount()
        val smartChoices = listOf(
            ListChoice(
                filterKey = "today",
                title = "我的一天",
                iconRes = R.drawable.ic_today,
                accentColor = if (isDark) Color(0xFFA8C7FA) else Color(0xFF2563EB),
                activeCount = activeTasks.count { it.value.matchesMyDayMode(myDayDisplayMode, today) },
            ),
            ListChoice(
                filterKey = "important",
                title = "重要",
                iconRes = R.drawable.ic_star,
                accentColor = ImportantAmber,
                activeCount = activeTasks.count { it.value.isImportant },
            ),
            ListChoice(
                filterKey = "planned",
                title = "计划中",
                iconRes = R.drawable.ic_planned,
                accentColor = if (isDark) Color(0xFF38BDF8) else Color(0xFF0284C7),
                activeCount = activeTasks.count { !it.value.dueDateKey.isNullOrBlank() },
            ),
            ListChoice(
                filterKey = "inbox",
                title = "收集箱",
                iconRes = R.drawable.ic_inbox,
                accentColor = if (isDark) Color(0xFFA8C7FA) else Color(0xFF2563EB),
                activeCount = activeTasks.count { it.value.listId.isNullOrBlank() },
            ),
            ListChoice(
                filterKey = "all",
                title = "全部待办",
                iconRes = R.drawable.ic_checklist,
                accentColor = if (isDark) Color(0xFFBEC6DC) else Color(0xFF475569),
                activeCount = activeTasks.size,
            ),
        )
        val customChoices = snapshot.lists.map { list ->
            ListChoice(
                filterKey = "list:${list.id}",
                title = list.value.title,
                iconRes = R.drawable.ic_list,
                accentColor = if (isDark) Color(0xFFA8C7FA) else Color(0xFF2563EB),
                activeCount = countsByList[list.id] ?: 0,
            )
        }
        smartChoices + customChoices
    }

    val effectiveFilterKey = remember(selectedFilterKey, listChoices, kind) {
        if (kind == WidgetKind.MY_DAY) {
            "today"
        } else if (listChoices.any { it.filterKey == selectedFilterKey }) {
            selectedFilterKey
        } else {
            "all"
        }
    }
    val selectedTitle = remember(effectiveFilterKey, listChoices) {
        listChoices.firstOrNull { it.filterKey == effectiveFilterKey }?.title ?: "我的一天"
    }

    val screenTitle = when (kind) {
        WidgetKind.LIST -> "配置待办清单小部件"
        WidgetKind.MY_DAY -> "配置我的一天小部件"
        WidgetKind.QUICK_ADD -> "配置快速添加小部件"
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Text(
                        text = screenTitle,
                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                },
                navigationIcon = {
                    IconButton(onClick = onCancel) {
                        Icon(
                            painter = painterResource(R.drawable.ic_close),
                            contentDescription = "取消",
                        )
                    }
                },
                actions = {
                    Button(
                        onClick = {
                            onSave(
                                TodoListWidgetConfig(
                                    filterKey = effectiveFilterKey,
                                    sortMode = sortMode,
                                    showCompleted = showCompleted,
                                    themeMode = themeMode,
                                    opacity = opacity,
                                ),
                                MyDayWidgetConfig(
                                    sortMode = sortMode,
                                    showCompleted = showCompleted,
                                    themeMode = themeMode,
                                    opacity = opacity,
                                    accentPreset = accentPreset,
                                ),
                                QuickAddWidgetConfig(
                                    filterKey = effectiveFilterKey,
                                    themeMode = themeMode,
                                    opacity = opacity,
                                ),
                            )
                        },
                        enabled = !isSaving,
                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp),
                        modifier = Modifier.padding(end = 12.dp),
                    ) {
                        Text(if (isSaving) "保存中…" else "保存")
                    }
                },
            )
        },
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .navigationBarsPadding(),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            item(key = "preview") {
                WidgetLivePreviewCard(
                    kind = kind,
                    title = selectedTitle,
                    filterKey = effectiveFilterKey,
                    themeMode = themeMode,
                    opacity = opacity,
                    accentPreset = accentPreset,
                    today = today,
                )
            }

            if (kind == WidgetKind.MY_DAY) {
                item(key = "accent") {
                    SectionCard(title = "主题色") {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            MyDayAccentPreset.entries.forEach { preset ->
                                val selected = accentPreset == preset
                                val circleColor = Color(if (isDark) preset.darkHex else preset.lightHex)
                                Column(
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(10.dp))
                                        .clickable { accentPreset = preset }
                                        .padding(6.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(34.dp)
                                            .clip(CircleShape)
                                            .background(circleColor)
                                            .then(
                                                if (selected) {
                                                    Modifier.border(2.5.dp, MaterialTheme.colorScheme.onSurface, CircleShape)
                                                } else {
                                                    Modifier
                                                },
                                            ),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        if (selected) {
                                            Icon(
                                                painter = painterResource(R.drawable.ic_check),
                                                contentDescription = preset.label,
                                                tint = Color.White,
                                                modifier = Modifier.size(18.dp),
                                            )
                                        }
                                    }
                                    Spacer(Modifier.height(4.dp))
                                    Text(
                                        text = preset.label,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = if (selected) {
                                            MaterialTheme.colorScheme.primary
                                        } else {
                                            MaterialTheme.colorScheme.onSurfaceVariant
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
            }

            if (kind == WidgetKind.LIST || kind == WidgetKind.MY_DAY) {
                item(key = "completed_toggle") {
                    SectionCard(title = "显示选项") {
                        Text(
                            text = "未完成待办排序",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Spacer(Modifier.height(6.dp))
                        FlowRow(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            TodoSortMode.entries.forEach { mode ->
                                FilterChip(
                                    modifier = Modifier.testTag("widget_sort_${mode.key}"),
                                    selected = sortMode == mode,
                                    onClick = { sortMode = mode },
                                    label = { Text(mode.label) },
                                )
                            }
                        }
                        Spacer(Modifier.height(8.dp))
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable { showCompleted = !showCompleted }
                                .padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = "显示已完成待办",
                                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                                )
                                Text(
                                    text = "在列表底部保留最近完成的任务，可直接取消勾选",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            Spacer(Modifier.width(12.dp))
                            Switch(
                                checked = showCompleted,
                                onCheckedChange = { showCompleted = it },
                            )
                        }
                    }
                }
            }

            item(key = "appearance") {
                SectionCard(title = "外观与透明度") {
                    Text(
                        text = "配色模式",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(6.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        WidgetThemeMode.entries.forEach { mode ->
                            FilterChip(
                                selected = themeMode == mode,
                                onClick = { themeMode = mode },
                                label = { Text(mode.label) },
                            )
                        }
                    }

                    Spacer(Modifier.height(12.dp))
                    Text(
                        text = "背景不透明度",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(6.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        WidgetOpacity.entries.forEach { item ->
                            FilterChip(
                                selected = opacity == item,
                                onClick = { opacity = item },
                                label = { Text(item.label) },
                            )
                        }
                    }
                }
            }

            if (kind == WidgetKind.LIST || kind == WidgetKind.QUICK_ADD) {
                item(key = "list_header") {
                    Text(
                        text = if (kind == WidgetKind.LIST) "选择展示的清单" else "默认快速添加目标",
                        style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                        color = MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                }

                items(listChoices, key = { it.filterKey }) { choice ->
                    val isSelected = effectiveFilterKey == choice.filterKey
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = if (isSelected) {
                            MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.55f)
                        } else {
                            MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f)
                        },
                        border = if (isSelected) {
                            BorderStroke(1.5.dp, MaterialTheme.colorScheme.primary)
                        } else {
                            null
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .clickable { selectedFilterKey = choice.filterKey },
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(
                                painter = painterResource(choice.iconRes),
                                contentDescription = choice.title,
                                tint = choice.accentColor,
                                modifier = Modifier.size(20.dp),
                            )
                            Spacer(Modifier.width(12.dp))
                            Text(
                                text = choice.title,
                                style = MaterialTheme.typography.bodyMedium.copy(
                                    fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Normal,
                                ),
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            if (choice.activeCount > 0) {
                                Text(
                                    text = "${choice.activeCount}",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                                Spacer(Modifier.width(10.dp))
                            }
                            if (isSelected) {
                                Icon(
                                    painter = painterResource(R.drawable.ic_check),
                                    contentDescription = "已选中",
                                    tint = MaterialTheme.colorScheme.primary,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SectionCard(
    title: String,
    content: @Composable () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurface,
            )
            Spacer(Modifier.height(10.dp))
            content()
        }
    }
}

@Composable
private fun WidgetLivePreviewCard(
    kind: WidgetKind,
    title: String,
    filterKey: String,
    themeMode: WidgetThemeMode,
    opacity: WidgetOpacity,
    accentPreset: MyDayAccentPreset,
    today: LocalDate,
) {
    val systemDark = isSystemInDarkTheme()
    val previewDark = when (themeMode) {
        WidgetThemeMode.SYSTEM -> systemDark
        WidgetThemeMode.LIGHT -> false
        WidgetThemeMode.DARK -> true
    }
    val surfaceColor = (if (previewDark) Color(0xFF1C1F24) else Color(0xFFFFFFFF)).copy(alpha = opacity.alpha)
    val onSurface = if (previewDark) Color(0xFFE2E2E9) else Color(0xFF0F172A)
    val onSurfaceVariant = if (previewDark) Color(0xFFC4C6D0) else Color(0xFF64748B)
    val cardBorder = if (previewDark) Color(0x2EFFFFFF) else Color(0x260F172A)
    val dividerColor = if (previewDark) Color(0x24FFFFFF) else Color(0x220F172A)
    val headerDividerColor = if (previewDark) Color(0x29FFFFFF) else Color(0x1F0F172A)
    val primary = if (previewDark) Color(0xFFA8C7FA) else Color(0xFF2563EB)
    val onPrimary = if (previewDark) Color(0xFF062E6F) else Color.White
    val headerAlpha = maxOf(opacity.alpha, 0.88f)
    val myDayHeaderColor = Color(if (previewDark) accentPreset.darkHex else accentPreset.lightHex)
        .copy(alpha = headerAlpha)
    val (listLightHex, listDarkHex) = resolveFilterHeaderHex(filterKey)
    val listHeaderColor = Color(if (previewDark) listDarkHex else listLightHex)
        .copy(alpha = headerAlpha)

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(20.dp))
            .background(
                Brush.linearGradient(
                    colors = listOf(Color(0xFF3B82F6), Color(0xFF6366F1), Color(0xFF14B8A6)),
                ),
            )
            .padding(16.dp),
    ) {
        when (kind) {
            WidgetKind.QUICK_ADD -> {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(22.dp))
                        .background(surfaceColor)
                        .border(1.dp, cardBorder, RoundedCornerShape(22.dp))
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        painter = painterResource(resolveFilterIconRes(filterKey)),
                        contentDescription = null,
                        tint = primary,
                        modifier = Modifier.size(18.dp),
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(
                        text = "快速添加到「$title」…",
                        color = onSurfaceVariant,
                        fontSize = 13.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Box(
                        modifier = Modifier
                            .size(28.dp)
                            .clip(CircleShape)
                            .background(primary),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.ic_add),
                            contentDescription = null,
                            tint = onPrimary,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }
            }

            WidgetKind.MY_DAY -> {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(16.dp))
                        .background(surfaceColor)
                        .border(1.dp, cardBorder, RoundedCornerShape(16.dp)),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(myDayHeaderColor)
                            .padding(horizontal = 14.dp, vertical = 11.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Icon(
                                    painter = painterResource(R.drawable.ic_today),
                                    contentDescription = null,
                                    tint = Color.White,
                                    modifier = Modifier.size(16.dp),
                                )
                                Spacer(Modifier.width(6.dp))
                                Text(
                                    text = "我的一天",
                                    color = Color.White,
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.Bold,
                                )
                            }
                            Text(
                                text = TodoDateUtils.formatHeaderDate(today),
                                color = Color.White.copy(alpha = 0.85f),
                                fontSize = 11.sp,
                            )
                        }
                        Box(
                            modifier = Modifier
                                .size(26.dp)
                                .clip(CircleShape)
                                .background(Color.White.copy(alpha = 0.18f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.ic_add),
                                contentDescription = null,
                                tint = Color.White,
                                modifier = Modifier.size(15.dp),
                            )
                        }
                    }
                    HorizontalDivider(thickness = 1.dp, color = headerDividerColor)
                    PreviewSampleRow(
                        title = "晨间计划整理",
                        meta = "今天 · 1/3",
                        important = true,
                        onSurface = onSurface,
                        onSurfaceVariant = onSurfaceVariant,
                    )
                    HorizontalDivider(
                        modifier = Modifier.padding(horizontal = 14.dp),
                        thickness = 1.dp,
                        color = dividerColor,
                    )
                    PreviewSampleRow(
                        title = "回复团队设计评审意见",
                        meta = "工作",
                        important = false,
                        onSurface = onSurface,
                        onSurfaceVariant = onSurfaceVariant,
                    )
                }
            }

            WidgetKind.LIST -> {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(16.dp))
                        .background(surfaceColor)
                        .border(1.dp, cardBorder, RoundedCornerShape(16.dp)),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(listHeaderColor)
                            .padding(horizontal = 14.dp, vertical = 11.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(
                            painter = painterResource(resolveFilterIconRes(filterKey)),
                            contentDescription = null,
                            tint = Color.White,
                            modifier = Modifier.size(17.dp),
                        )
                        Spacer(Modifier.width(6.dp))
                        Text(
                            text = title,
                            color = Color.White,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Spacer(Modifier.width(6.dp))
                        Text(
                            text = "2",
                            color = Color.White.copy(alpha = 0.85f),
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.weight(1f),
                        )
                        Box(
                            modifier = Modifier
                                .size(26.dp)
                                .clip(CircleShape)
                                .background(Color.White.copy(alpha = 0.18f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                painter = painterResource(R.drawable.ic_add),
                                contentDescription = null,
                                tint = Color.White,
                                modifier = Modifier.size(15.dp),
                            )
                        }
                    }
                    HorizontalDivider(thickness = 1.dp, color = headerDividerColor)
                    PreviewSampleRow(
                        title = "准备项目周报",
                        meta = "今天 · 2/4",
                        important = true,
                        onSurface = onSurface,
                        onSurfaceVariant = onSurfaceVariant,
                    )
                    HorizontalDivider(
                        modifier = Modifier.padding(horizontal = 14.dp),
                        thickness = 1.dp,
                        color = dividerColor,
                    )
                    PreviewSampleRow(
                        title = "买牛奶和咖啡豆",
                        meta = "生活",
                        important = false,
                        onSurface = onSurface,
                        onSurfaceVariant = onSurfaceVariant,
                    )
                }
            }
        }
    }
}

@Composable
private fun PreviewSampleRow(
    title: String,
    meta: String,
    important: Boolean,
    onSurface: Color,
    onSurfaceVariant: Color,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            painter = painterResource(R.drawable.ic_checkbox_unchecked),
            contentDescription = null,
            tint = onSurfaceVariant,
            modifier = Modifier.size(18.dp),
        )
        Spacer(Modifier.width(8.dp))
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = title,
                color = onSurface,
                fontSize = 13.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = meta,
                color = onSurfaceVariant,
                fontSize = 11.sp,
                maxLines = 1,
            )
        }
        Icon(
            painter = painterResource(if (important) R.drawable.ic_star else R.drawable.ic_star_outline),
            contentDescription = null,
            tint = if (important) ImportantAmber else onSurfaceVariant,
            modifier = Modifier.size(15.dp),
        )
    }
}
