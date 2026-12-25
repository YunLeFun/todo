package `fun`.yunle.todo.widget

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.ColorFilter
import androidx.glance.GlanceModifier
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.action.actionParametersOf
import androidx.glance.action.clickable
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextDecoration
import androidx.glance.text.TextStyle
import `fun`.yunle.todo.R
import `fun`.yunle.todo.data.DueTone
import `fun`.yunle.todo.data.TodoUiSnapshot
import `fun`.yunle.todo.data.model.TodoTaskItem
import java.time.LocalDate

@Composable
internal fun WidgetTaskRow(
    context: Context,
    task: TodoTaskItem,
    snapshot: TodoUiSnapshot,
    resolvedFilterKey: String,
    showListBadge: Boolean,
    palette: WidgetPalette,
    layout: ListWidgetLayoutSpec,
    today: LocalDate,
    showDivider: Boolean = true,
) {
    val meta = formatTaskMeta(
        task = task,
        snapshot = snapshot,
        showListBadge = showListBadge,
        today = today,
    )
    val isCompleted = task.value.isCompleted
    val openIntent = WidgetIntents.openTask(
        context = context,
        taskId = task.id,
        filterKey = resolvedFilterKey,
    )

    Column(modifier = GlanceModifier.fillMaxWidth()) {
        Row(
            modifier = GlanceModifier
                .fillMaxWidth()
                .padding(horizontal = layout.paddingDp.dp, vertical = layout.rowVerticalPaddingDp.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                modifier = GlanceModifier
                    .size(28.dp)
                    .clickable(
                        actionRunCallback<ToggleTaskAction>(
                            actionParametersOf(
                                WidgetTaskIdKey to task.id,
                                WidgetExpectedUidKey to snapshot.activeUid,
                                WidgetTargetCompletedKey to !isCompleted,
                            ),
                        ),
                    ),
                contentAlignment = Alignment.CenterStart,
            ) {
                if (isCompleted) {
                    Image(
                        provider = ImageProvider(R.drawable.ic_checkbox_checked),
                        contentDescription = "取消完成",
                        modifier = GlanceModifier.size(20.dp),
                    )
                } else {
                    Image(
                        provider = ImageProvider(R.drawable.ic_checkbox_unchecked),
                        contentDescription = "完成待办",
                        colorFilter = ColorFilter.tint(palette.checkboxStroke),
                        modifier = GlanceModifier.size(20.dp),
                    )
                }
            }

            Spacer(GlanceModifier.width(4.dp))

            Column(
                modifier = GlanceModifier
                    .defaultWeight()
                    .clickable(actionStartActivity(openIntent)),
            ) {
                Row(
                    modifier = GlanceModifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = task.value.title,
                        style = TextStyle(
                            color = if (isCompleted) palette.onSurfaceVariant else palette.onSurface,
                            fontSize = if (layout.isCompactWidth) 13.sp else 14.sp,
                            fontWeight = if (isCompleted) FontWeight.Normal else FontWeight.Medium,
                            textDecoration = if (isCompleted) TextDecoration.LineThrough else TextDecoration.None,
                        ),
                        maxLines = 1,
                        modifier = GlanceModifier.defaultWeight(),
                    )

                    if (!layout.showSecondaryMeta && meta.dueDisplay != null) {
                        Spacer(GlanceModifier.width(4.dp))
                        Text(
                            text = meta.dueDisplay.label,
                            style = TextStyle(
                                color = dueToneColor(meta.dueDisplay.tone, palette),
                                fontSize = 11.sp,
                            ),
                            maxLines = 1,
                        )
                    }
                }

                if (layout.showSecondaryMeta && !meta.isEmpty) {
                    WidgetTaskMetaRow(meta = meta, palette = palette)
                }
            }

            if (layout.showStarToggle) {
                Box(
                    modifier = GlanceModifier
                        .size(28.dp)
                        .clickable(
                            actionRunCallback<ToggleImportantAction>(
                                actionParametersOf(
                                    WidgetTaskIdKey to task.id,
                                    WidgetExpectedUidKey to snapshot.activeUid,
                                ),
                            ),
                        ),
                    contentAlignment = Alignment.CenterEnd,
                ) {
                    if (task.value.isImportant) {
                        Image(
                            provider = ImageProvider(R.drawable.ic_star),
                            contentDescription = "取消重要",
                            colorFilter = ColorFilter.tint(palette.importantAmber),
                            modifier = GlanceModifier.size(16.dp),
                        )
                    } else {
                        Image(
                            provider = ImageProvider(R.drawable.ic_star_outline),
                            contentDescription = "标为重要",
                            colorFilter = ColorFilter.tint(palette.starOutline),
                            modifier = GlanceModifier.size(16.dp),
                        )
                    }
                }
            }
        }

        if (showDivider) {
            Box(
                modifier = GlanceModifier
                    .fillMaxWidth()
                    .padding(horizontal = layout.paddingDp.dp),
            ) {
                Box(
                    modifier = GlanceModifier
                        .fillMaxWidth()
                        .height(1.dp)
                        .background(palette.divider),
                ) {}
            }
        }
    }
}

@Composable
internal fun WidgetCompletedSectionHeader(
    count: Int,
    hasPrecedingActiveTasks: Boolean,
    palette: WidgetPalette,
    layout: ListWidgetLayoutSpec,
) {
    Column(modifier = GlanceModifier.fillMaxWidth()) {
        if (hasPrecedingActiveTasks) {
            Box(
                modifier = GlanceModifier
                    .fillMaxWidth()
                    .height(1.dp)
                    .background(palette.divider),
            ) {}
        }
        Box(
            modifier = GlanceModifier
                .fillMaxWidth()
                .background(palette.sectionHeaderSurface)
                .padding(horizontal = layout.paddingDp.dp, vertical = 6.dp),
        ) {
            Text(
                text = "已完成 ($count)",
                style = TextStyle(
                    color = palette.onSurfaceVariant,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Medium,
                ),
                maxLines = 1,
            )
        }
        Box(
            modifier = GlanceModifier
                .fillMaxWidth()
                .height(1.dp)
                .background(palette.divider),
        ) {}
    }
}

@Composable
private fun WidgetTaskMetaRow(
    meta: WidgetTaskMeta,
    palette: WidgetPalette,
) {
    Row(
        modifier = GlanceModifier.fillMaxWidth().padding(top = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        var hasPreceding = false

        if (meta.dueDisplay != null) {
            Text(
                text = meta.dueDisplay.label,
                style = TextStyle(
                    color = dueToneColor(meta.dueDisplay.tone, palette),
                    fontSize = 11.sp,
                ),
                maxLines = 1,
            )
            hasPreceding = true
        }

        if (meta.checklistLabel != null) {
            if (hasPreceding) {
                MetaDot(palette)
            }
            Text(
                text = "✓ ${meta.checklistLabel}",
                style = TextStyle(
                    color = palette.onSurfaceVariant,
                    fontSize = 11.sp,
                ),
                maxLines = 1,
            )
            hasPreceding = true
        }

        if (meta.listName != null) {
            if (hasPreceding) {
                MetaDot(palette)
            }
            Text(
                text = meta.listName,
                style = TextStyle(
                    color = palette.onSurfaceVariant,
                    fontSize = 11.sp,
                ),
                maxLines = 1,
            )
            hasPreceding = true
        }

        if (meta.hasNote) {
            if (hasPreceding) {
                MetaDot(palette)
            }
            Image(
                provider = ImageProvider(R.drawable.ic_notes),
                contentDescription = "有备注",
                colorFilter = ColorFilter.tint(palette.onSurfaceVariant),
                modifier = GlanceModifier.size(11.dp),
            )
        }
    }
}

@Composable
private fun MetaDot(palette: WidgetPalette) {
    Text(
        text = " · ",
        style = TextStyle(
            color = palette.onSurfaceVariant,
            fontSize = 11.sp,
        ),
    )
}

private fun dueToneColor(tone: DueTone, palette: WidgetPalette) = when (tone) {
    DueTone.OVERDUE -> palette.error
    DueTone.TODAY -> palette.primary
    DueTone.TOMORROW, DueTone.UPCOMING -> palette.onSurfaceVariant
}
