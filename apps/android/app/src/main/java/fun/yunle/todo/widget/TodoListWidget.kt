package `fun`.yunle.todo.widget

import android.appwidget.AppWidgetManager
import android.content.Context
import android.os.Bundle
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.ColorFilter
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.LocalSize
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.lazy.LazyColumn
import androidx.glance.appwidget.lazy.items
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import `fun`.yunle.todo.R
import `fun`.yunle.todo.TodoApplication
import `fun`.yunle.todo.auth.AuthStatus
import `fun`.yunle.todo.data.TodoUiSnapshot
import `fun`.yunle.todo.data.model.StartupViewPreferences
import java.time.LocalDate

class TodoListWidget internal constructor(
    private val capturedInput: TodoListRenderInput?,
) : GlanceAppWidget() {
    constructor() : this(null)

    override val sizeMode: SizeMode = SizeMode.Exact

    override suspend fun onDelete(context: Context, glanceId: GlanceId) {
        val appWidgetId = runCatching {
            GlanceAppWidgetManager(context).getAppWidgetId(glanceId)
        }.getOrDefault(AppWidgetManager.INVALID_APPWIDGET_ID)
        if (appWidgetId != AppWidgetManager.INVALID_APPWIDGET_ID) {
            WidgetPrefsStore.clear(context, appWidgetId)
        }
        super.onDelete(context, glanceId)
    }

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val app = context.applicationContext as? TodoApplication ?: return
        val appWidgetId = runCatching {
            GlanceAppWidgetManager(context).getAppWidgetId(id)
        }.getOrDefault(AppWidgetManager.INVALID_APPWIDGET_ID)

        val directInput = capturedInput
        if (directInput != null) {
            provideContent {
                if (app.repository.snapshot.value.activeUid != directInput.snapshot.activeUid) {
                    directInput.guardRejected.set(true)
                    Box(modifier = GlanceModifier.fillMaxSize()) {}
                    return@provideContent
                }
                val size = LocalSize.current
                val layout = resolveListWidgetLayoutSpec(size)
                val palette = resolveWidgetPalette(directInput.config.themeMode, directInput.config.opacity)
                val filterAccent = resolveFilterAccent(directInput.query.view.filterKey, directInput.config.themeMode)

                TodoListWidgetContent(
                    context = context,
                    appWidgetId = appWidgetId,
                    snapshot = directInput.snapshot,
                    query = directInput.query,
                    palette = palette,
                    filterAccent = filterAccent,
                    layout = layout,
                    canSync = directInput.canSync,
                    today = directInput.today,
                )
            }
            return
        }

        // Managed Glance session fallback (e.g. API 26-31 GlanceRemoteViewsService): keep reactive,
        // preserve exact LocalSize variants, and mark this widget as managed so TodoWidgetUpdater
        // never skips corrective refreshes via cached fingerprints.
        TodoWidgetUpdater.markManagedSessionObserved(appWidgetId)
        provideContent {
            val snapshot by app.repository.snapshot.collectAsState()
            val authSnapshot by app.authManager.snapshot.collectAsState()
            val configRevision by WidgetPrefsStore.revision.collectAsState()
            val modeRevision by StartupViewPreferences.myDayModeRevision.collectAsState()
            val config = configRevision.let { WidgetPrefsStore.getListConfig(context, appWidgetId) }
            val myDayDisplayMode = modeRevision.let {
                StartupViewPreferences(
                    context.getSharedPreferences(StartupViewPreferences.PREFS_NAME, Context.MODE_PRIVATE),
                ).getMyDayDisplayMode()
            }
            val size = LocalSize.current
            val layout = resolveListWidgetLayoutSpec(size)
            val today = LocalDate.now()
            val query = queryTasksForWidget(
                snapshot = snapshot,
                filterKey = config.filterKey,
                showCompleted = config.showCompleted,
                today = today,
                myDayDisplayMode = myDayDisplayMode,
            )
            val palette = resolveWidgetPalette(config.themeMode, config.opacity)
            val filterAccent = resolveFilterAccent(query.view.filterKey, config.themeMode)
            val canSync = authSnapshot.status == AuthStatus.AUTHENTICATED

            TodoListWidgetContent(
                context = context,
                appWidgetId = appWidgetId,
                snapshot = snapshot,
                query = query,
                palette = palette,
                filterAccent = filterAccent,
                layout = layout,
                canSync = canSync,
                today = today,
            )
        }
    }
}

@Composable
private fun TodoListWidgetContent(
    context: Context,
    appWidgetId: Int,
    snapshot: TodoUiSnapshot,
    query: WidgetTaskQueryResult,
    palette: WidgetPalette,
    filterAccent: androidx.glance.unit.ColorProvider,
    layout: ListWidgetLayoutSpec,
    canSync: Boolean,
    today: LocalDate,
) {
    Column(
        modifier = GlanceModifier
            .fillMaxSize()
            .background(palette.surface)
            .cornerRadius(20.dp)
            .padding(layout.paddingDp.dp),
    ) {
        Row(
            modifier = GlanceModifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                modifier = GlanceModifier
                    .defaultWeight()
                    .clickable(
                        actionStartActivity(
                            WidgetIntents.openFilter(
                                context = context,
                                filterKey = query.view.filterKey,
                                appWidgetId = appWidgetId,
                            ),
                        ),
                    ),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Image(
                    provider = ImageProvider(resolveFilterIconRes(query.view.filterKey)),
                    contentDescription = query.view.title,
                    colorFilter = ColorFilter.tint(filterAccent),
                    modifier = GlanceModifier.size(18.dp),
                )
                Spacer(GlanceModifier.width(6.dp))
                Column(modifier = GlanceModifier.defaultWeight()) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            text = query.view.title,
                            style = TextStyle(
                                color = palette.onSurface,
                                fontSize = if (layout.isCompactWidth) 14.sp else 15.sp,
                                fontWeight = FontWeight.Bold,
                            ),
                            maxLines = 1,
                        )
                        if (query.totalActiveCount > 0) {
                            Spacer(GlanceModifier.width(6.dp))
                            Text(
                                text = "${query.totalActiveCount}",
                                style = TextStyle(
                                    color = palette.onSurfaceVariant,
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.Medium,
                                ),
                                maxLines = 1,
                            )
                        }
                    }
                    val subtitle = query.view.subtitle
                    if (subtitle != null && (layout.showSubtitle || query.view.isFallback)) {
                        Text(
                            text = subtitle,
                            style = TextStyle(
                                color = if (query.view.isFallback) palette.error else palette.onSurfaceVariant,
                                fontSize = 11.sp,
                            ),
                            maxLines = 1,
                        )
                    }
                }
            }

            if (layout.showSyncButton && canSync) {
                Box(
                    modifier = GlanceModifier
                        .size(28.dp)
                        .clickable(actionRunCallback<SyncNowAction>()),
                    contentAlignment = Alignment.Center,
                ) {
                    Image(
                        provider = ImageProvider(R.drawable.ic_sync),
                        contentDescription = "立即同步",
                        colorFilter = ColorFilter.tint(palette.onSurfaceVariant),
                        modifier = GlanceModifier.size(16.dp),
                    )
                }
                Spacer(GlanceModifier.width(2.dp))
            }

            if ((layout.showSettingsButton || query.view.isFallback) &&
                appWidgetId != AppWidgetManager.INVALID_APPWIDGET_ID
            ) {
                Box(
                    modifier = GlanceModifier
                        .size(28.dp)
                        .clickable(
                            actionStartActivity(
                                WidgetIntents.configureWidget(
                                    context = context,
                                    appWidgetId = appWidgetId,
                                    kind = WidgetKind.LIST,
                                ),
                            ),
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    Image(
                        provider = ImageProvider(R.drawable.ic_tune),
                        contentDescription = "配置小部件",
                        colorFilter = ColorFilter.tint(palette.onSurfaceVariant),
                        modifier = GlanceModifier.size(16.dp),
                    )
                }
                Spacer(GlanceModifier.width(4.dp))
            }

            val addBtnSize = if (layout.isCompactHeight) 28.dp else 30.dp
            Box(
                modifier = GlanceModifier
                    .size(addBtnSize)
                    .cornerRadius(15.dp)
                    .background(palette.primary)
                    .clickable(
                        actionStartActivity(
                            WidgetIntents.quickAdd(
                                context = context,
                                filterKey = query.view.filterKey,
                                appWidgetId = appWidgetId,
                            ),
                        ),
                    ),
                contentAlignment = Alignment.Center,
            ) {
                Image(
                    provider = ImageProvider(R.drawable.ic_add),
                    contentDescription = "快速添加",
                    colorFilter = ColorFilter.tint(palette.onPrimary),
                    modifier = GlanceModifier.size(16.dp),
                )
            }
        }

        Spacer(GlanceModifier.height(if (layout.isCompactHeight) 6.dp else 10.dp))

        if (query.activeTasks.isEmpty() && query.completedTasks.isEmpty()) {
            Box(
                modifier = GlanceModifier
                    .fillMaxWidth()
                    .defaultWeight()
                    .clickable(
                        actionStartActivity(
                            WidgetIntents.quickAdd(
                                context = context,
                                filterKey = query.view.filterKey,
                                appWidgetId = appWidgetId,
                            ),
                        ),
                    ),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = "暂无待办 · 点 + 快速记录",
                    style = TextStyle(
                        color = palette.onSurfaceVariant,
                        fontSize = 13.sp,
                    ),
                    maxLines = 1,
                )
            }
        } else {
            LazyColumn(modifier = GlanceModifier.fillMaxWidth().defaultWeight()) {
                items(
                    query.activeTasks,
                    itemId = { stableWidgetTaskItemId(it.id, completedSection = false) },
                ) { task ->
                    WidgetTaskRow(
                        context = context,
                        task = task,
                        snapshot = snapshot,
                        resolvedFilterKey = query.view.filterKey,
                        showListBadge = query.view.showListBadge,
                        palette = palette,
                        layout = layout,
                        today = today,
                    )
                }

                if (query.completedTasks.isNotEmpty()) {
                    item(itemId = -100L) {
                        Text(
                            text = "已完成 (${query.completedTasks.size})",
                            style = TextStyle(
                                color = palette.onSurfaceVariant,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.Medium,
                            ),
                            modifier = GlanceModifier.padding(top = 6.dp, bottom = 2.dp),
                        )
                    }
                    items(
                        query.completedTasks,
                        itemId = { stableWidgetTaskItemId(it.id, completedSection = true) },
                    ) { task ->
                        WidgetTaskRow(
                            context = context,
                            task = task,
                            snapshot = snapshot,
                            resolvedFilterKey = query.view.filterKey,
                            showListBadge = query.view.showListBadge,
                            palette = palette,
                            layout = layout,
                            today = today,
                        )
                    }
                }
            }
        }
    }
}

class TodoListWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = TodoListWidget()

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        dispatchDirectWidgetUpdate(context, WidgetKind.LIST, appWidgetIds)
    }

    override fun onAppWidgetOptionsChanged(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetId: Int,
        newOptions: Bundle,
    ) {
        if (android.os.Build.VERSION.SDK_INT <= android.os.Build.VERSION_CODES.S ||
            TodoWidgetUpdater.isManagedSessionObserved(appWidgetId)
        ) {
            super.onAppWidgetOptionsChanged(context, appWidgetManager, appWidgetId, newOptions)
            dispatchDirectWidgetUpdate(
                context,
                WidgetKind.LIST,
                intArrayOf(appWidgetId),
                newOptions,
                claimBroadcastPendingResult = false,
            )
        } else {
            dispatchDirectWidgetUpdate(
                context,
                WidgetKind.LIST,
                intArrayOf(appWidgetId),
                newOptions,
                claimBroadcastPendingResult = true,
            )
        }
    }

    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        super.onDeleted(context, appWidgetIds)
        appWidgetIds.forEach { WidgetPrefsStore.clear(context, it) }
    }
}
