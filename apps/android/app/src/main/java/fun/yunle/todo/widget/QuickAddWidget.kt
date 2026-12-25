package `fun`.yunle.todo.widget

import android.appwidget.AppWidgetManager
import android.content.Context
import android.os.Bundle
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.unit.DpSize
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
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.cornerRadius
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
import java.time.LocalDate

class QuickAddWidget internal constructor(
    private val capturedInput: QuickAddRenderInput?,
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
                val size = LocalSize.current
                val mode = resolveQuickAddLayoutMode(size)
                val palette = resolveWidgetPalette(directInput.config.themeMode, directInput.config.opacity)
                val filterAccent = resolveFilterAccent(directInput.resolvedView.filterKey, directInput.config.themeMode)

                QuickAddWidgetContent(
                    context = context,
                    appWidgetId = appWidgetId,
                    size = size,
                    mode = mode,
                    resolvedView = directInput.resolvedView,
                    palette = palette,
                    filterAccent = filterAccent,
                )
            }
            return
        }

        // Managed Glance session fallback: keep reactive, preserve exact LocalSize variants, and
        // mark this widget as managed so TodoWidgetUpdater never skips corrective refreshes.
        TodoWidgetUpdater.markManagedSessionObserved(appWidgetId)
        provideContent {
            val snapshot by app.repository.snapshot.collectAsState()
            val configRevision by WidgetPrefsStore.revision.collectAsState()
            val config = configRevision.let { WidgetPrefsStore.getQuickAddConfig(context, appWidgetId) }
            val resolvedView = resolveWidgetView(
                snapshot = snapshot,
                filterKey = config.filterKey,
                today = LocalDate.now(),
            )
            val size = LocalSize.current
            val mode = resolveQuickAddLayoutMode(size)
            val palette = resolveWidgetPalette(config.themeMode, config.opacity)
            val filterAccent = resolveFilterAccent(resolvedView.filterKey, config.themeMode)

            QuickAddWidgetContent(
                context = context,
                appWidgetId = appWidgetId,
                size = size,
                mode = mode,
                resolvedView = resolvedView,
                palette = palette,
                filterAccent = filterAccent,
            )
        }
    }
}

@Composable
private fun QuickAddWidgetContent(
    context: Context,
    appWidgetId: Int,
    size: DpSize,
    mode: QuickAddLayoutMode,
    resolvedView: ResolvedWidgetView,
    palette: WidgetPalette,
    filterAccent: androidx.glance.unit.ColorProvider,
) {
    val addAction = actionStartActivity(
        WidgetIntents.quickAdd(
            context = context,
            filterKey = resolvedView.filterKey,
            appWidgetId = appWidgetId,
        ),
    )

    when (mode) {
        QuickAddLayoutMode.ICON_ONLY -> {
            Column(
                modifier = GlanceModifier
                    .fillMaxSize()
                    .background(palette.primary)
                    .cornerRadius(16.dp)
                    .clickable(addAction)
                    .padding(6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Image(
                    provider = ImageProvider(R.drawable.ic_add),
                    contentDescription = "添加到${resolvedView.title}",
                    colorFilter = ColorFilter.tint(palette.onPrimary),
                    modifier = GlanceModifier.size(24.dp),
                )
                if (size.height >= 54.dp) {
                    Spacer(GlanceModifier.height(2.dp))
                    Text(
                        text = if (resolvedView.filterKey == "today") "记一条" else resolvedView.title,
                        style = TextStyle(
                            color = palette.onPrimary,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium,
                        ),
                        maxLines = 1,
                    )
                }
            }
        }

        QuickAddLayoutMode.COMPACT_PILL -> {
            Box(
                modifier = GlanceModifier
                    .fillMaxSize()
                    .background(palette.cardBorder)
                    .cornerRadius(22.dp)
                    .padding(1.dp),
            ) {
                Row(
                    modifier = GlanceModifier
                        .fillMaxSize()
                        .background(palette.surface)
                        .cornerRadius(21.dp)
                        .clickable(addAction)
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(
                        modifier = GlanceModifier
                            .size(28.dp)
                            .cornerRadius(14.dp)
                            .background(palette.primary),
                        contentAlignment = Alignment.Center,
                    ) {
                        Image(
                            provider = ImageProvider(R.drawable.ic_add),
                            contentDescription = "快速添加",
                            colorFilter = ColorFilter.tint(palette.onPrimary),
                            modifier = GlanceModifier.size(16.dp),
                        )
                    }
                    Spacer(GlanceModifier.width(8.dp))
                    Text(
                        text = "添加到 ${resolvedView.title}",
                        style = TextStyle(
                            color = palette.onSurface,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                        ),
                        maxLines = 1,
                        modifier = GlanceModifier.defaultWeight(),
                    )
                }
            }
        }

        QuickAddLayoutMode.WIDE_BAR -> {
            Box(
                modifier = GlanceModifier
                    .fillMaxSize()
                    .background(palette.cardBorder)
                    .cornerRadius(24.dp)
                    .padding(1.dp),
            ) {
                Row(
                    modifier = GlanceModifier
                        .fillMaxSize()
                        .background(palette.surface)
                        .cornerRadius(23.dp)
                        .clickable(addAction)
                        .padding(horizontal = 14.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Image(
                        provider = ImageProvider(resolveFilterIconRes(resolvedView.filterKey)),
                        contentDescription = resolvedView.title,
                        colorFilter = ColorFilter.tint(filterAccent),
                        modifier = GlanceModifier.size(18.dp),
                    )
                    Spacer(GlanceModifier.width(8.dp))
                    Text(
                        text = "快速添加到「${resolvedView.title}」…",
                        style = TextStyle(
                            color = palette.onSurfaceVariant,
                            fontSize = 14.sp,
                        ),
                        maxLines = 1,
                        modifier = GlanceModifier.defaultWeight(),
                    )
                    if (appWidgetId != AppWidgetManager.INVALID_APPWIDGET_ID) {
                        Box(
                            modifier = GlanceModifier
                                .size(28.dp)
                                .clickable(
                                    actionStartActivity(
                                        WidgetIntents.configureWidget(
                                            context = context,
                                            appWidgetId = appWidgetId,
                                            kind = WidgetKind.QUICK_ADD,
                                        ),
                                    ),
                                ),
                            contentAlignment = Alignment.Center,
                        ) {
                            Image(
                                provider = ImageProvider(R.drawable.ic_tune),
                                contentDescription = "配置快速添加",
                                colorFilter = ColorFilter.tint(palette.onSurfaceVariant),
                                modifier = GlanceModifier.size(16.dp),
                            )
                        }
                        Spacer(GlanceModifier.width(4.dp))
                    }
                    Box(
                        modifier = GlanceModifier
                            .size(30.dp)
                            .cornerRadius(15.dp)
                            .background(palette.primary)
                            .clickable(addAction),
                        contentAlignment = Alignment.Center,
                    ) {
                        Image(
                            provider = ImageProvider(R.drawable.ic_add),
                            contentDescription = "添加待办",
                            colorFilter = ColorFilter.tint(palette.onPrimary),
                            modifier = GlanceModifier.size(16.dp),
                        )
                    }
                }
            }
        }

        QuickAddLayoutMode.CARD -> {
            Box(
                modifier = GlanceModifier
                    .fillMaxSize()
                    .background(palette.cardBorder)
                    .cornerRadius(16.dp)
                    .padding(1.dp),
            ) {
                Column(
                    modifier = GlanceModifier
                        .fillMaxSize()
                        .background(palette.surface)
                        .cornerRadius(15.dp)
                        .clickable(addAction)
                        .padding(12.dp),
                ) {
                    Row(
                        modifier = GlanceModifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Image(
                            provider = ImageProvider(resolveFilterIconRes(resolvedView.filterKey)),
                            contentDescription = resolvedView.title,
                            colorFilter = ColorFilter.tint(filterAccent),
                            modifier = GlanceModifier.size(18.dp),
                        )
                        Spacer(GlanceModifier.width(6.dp))
                        Text(
                            text = resolvedView.title,
                            style = TextStyle(
                                color = palette.onSurface,
                                fontSize = 14.sp,
                                fontWeight = FontWeight.Bold,
                            ),
                            maxLines = 1,
                            modifier = GlanceModifier.defaultWeight(),
                        )
                        if (appWidgetId != AppWidgetManager.INVALID_APPWIDGET_ID) {
                            Box(
                                modifier = GlanceModifier
                                    .size(26.dp)
                                    .clickable(
                                        actionStartActivity(
                                            WidgetIntents.configureWidget(
                                                context = context,
                                                appWidgetId = appWidgetId,
                                                kind = WidgetKind.QUICK_ADD,
                                            ),
                                        ),
                                    ),
                                contentAlignment = Alignment.Center,
                            ) {
                                Image(
                                    provider = ImageProvider(R.drawable.ic_tune),
                                    contentDescription = "配置快速添加",
                                    colorFilter = ColorFilter.tint(palette.onSurfaceVariant),
                                    modifier = GlanceModifier.size(15.dp),
                                )
                            }
                        }
                    }

                    Spacer(GlanceModifier.defaultWeight())

                    Row(
                        modifier = GlanceModifier
                            .fillMaxWidth()
                            .cornerRadius(14.dp)
                            .background(palette.primary)
                            .clickable(addAction)
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Image(
                            provider = ImageProvider(R.drawable.ic_add),
                            contentDescription = "添加待办",
                            colorFilter = ColorFilter.tint(palette.onPrimary),
                            modifier = GlanceModifier.size(18.dp),
                        )
                        Spacer(GlanceModifier.width(6.dp))
                        Text(
                            text = "添加待办",
                            style = TextStyle(
                                color = palette.onPrimary,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                            ),
                            maxLines = 1,
                        )
                    }
                }
            }
        }
    }
}

class QuickAddWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = QuickAddWidget()

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        dispatchDirectWidgetUpdate(context, WidgetKind.QUICK_ADD, appWidgetIds)
    }

    override fun onAppWidgetOptionsChanged(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetId: Int,
        newOptions: Bundle,
    ) {
        if (TodoWidgetUpdater.isManagedSessionObserved(appWidgetId)) {
            super.onAppWidgetOptionsChanged(context, appWidgetManager, appWidgetId, newOptions)
            dispatchDirectWidgetUpdate(
                context,
                WidgetKind.QUICK_ADD,
                intArrayOf(appWidgetId),
                newOptions,
                claimBroadcastPendingResult = false,
            )
        } else {
            dispatchDirectWidgetUpdate(
                context,
                WidgetKind.QUICK_ADD,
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
