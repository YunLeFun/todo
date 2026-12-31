package `fun`.yunle.todo.ui

import android.provider.Settings
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.FlowRowScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.R
import `fun`.yunle.todo.data.model.TodoStatus
import `fun`.yunle.todo.ui.theme.ImportantAmber
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

@Composable
fun AnimatedTaskCheckbox(
    checked: Boolean,
    onToggle: () -> Unit,
    contentDescription: String,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val reduceMotion = remember(context) {
        runCatching {
            Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) <= 0f
        }.getOrDefault(false)
    }

    var previousChecked by remember { mutableStateOf(checked) }
    val scaleAnim = remember { Animatable(1f) }
    val burstProgress = remember { Animatable(0f) }

    LaunchedEffect(checked) {
        if (!previousChecked && checked) {
            previousChecked = true
            if (!reduceMotion) {
                scaleAnim.snapTo(0.84f)
                scaleAnim.animateTo(
                    targetValue = 1f,
                    animationSpec = spring(
                        dampingRatio = Spring.DampingRatioMediumBouncy,
                        stiffness = Spring.StiffnessMedium,
                    ),
                )
            }
        } else {
            previousChecked = checked
            if (!checked) {
                burstProgress.snapTo(0f)
            }
        }
    }

    var wasCompletedByTap by remember { mutableStateOf(false) }
    LaunchedEffect(checked, wasCompletedByTap) {
        if (checked && wasCompletedByTap && !reduceMotion) {
            burstProgress.snapTo(0f)
            burstProgress.animateTo(
                targetValue = 1f,
                animationSpec = tween(durationMillis = 380, easing = FastOutSlowInEasing),
            )
            wasCompletedByTap = false
        } else if (!checked) {
            wasCompletedByTap = false
        }
    }

    val primaryColor = MaterialTheme.colorScheme.primary
    val secondaryColor = ImportantAmber

    Box(
        contentAlignment = Alignment.Center,
        modifier = modifier.size(44.dp),
    ) {
        val progress = burstProgress.value
        if (progress in 0.01f..0.99f) {
            Canvas(modifier = Modifier.size(44.dp)) {
                val center = Offset(size.width / 2f, size.height / 2f)
                val maxRadius = size.minDimension * 0.48f
                val alpha = (1f - progress).coerceIn(0f, 1f)

                drawCircle(
                    color = primaryColor.copy(alpha = alpha * 0.42f),
                    radius = maxRadius * (0.45f + 0.55f * progress),
                    center = center,
                    style = Stroke(width = 2.dp.toPx() * (1f - progress * 0.4f)),
                )

                val particleCount = 8
                for (i in 0 until particleCount) {
                    val angle = i * (2.0 * PI / particleCount)
                    val dist = maxRadius * (0.36f + 0.64f * progress)
                    val px = center.x + (cos(angle) * dist).toFloat()
                    val py = center.y + (sin(angle) * dist).toFloat()
                    drawCircle(
                        color = (if (i % 2 == 0) primaryColor else secondaryColor).copy(alpha = alpha * 0.9f),
                        radius = (2.3f * (1f - progress * 0.55f)).dp.toPx(),
                        center = Offset(px, py),
                    )
                }
            }
        }

        IconButton(
            onClick = {
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                if (!checked) {
                    wasCompletedByTap = true
                }
                onToggle()
            },
            modifier = Modifier.size(44.dp),
        ) {
            Icon(
                painter = painterResource(
                    if (checked) R.drawable.ic_checkbox_checked else R.drawable.ic_checkbox_unchecked,
                ),
                contentDescription = contentDescription,
                tint = Color.Unspecified,
                modifier = Modifier
                    .size(22.dp)
                    .graphicsLayer(
                        scaleX = scaleAnim.value,
                        scaleY = scaleAnim.value,
                    ),
            )
        }
    }
}

@Composable
fun AnimatedStarButton(
    important: Boolean,
    onToggle: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val haptic = LocalHapticFeedback.current
    var previousImportant by remember { mutableStateOf(important) }
    val scaleAnim = remember { Animatable(1f) }

    LaunchedEffect(important) {
        if (!previousImportant && important) {
            scaleAnim.snapTo(0.78f)
            scaleAnim.animateTo(
                targetValue = 1f,
                animationSpec = spring(
                    dampingRatio = Spring.DampingRatioMediumBouncy,
                    stiffness = Spring.StiffnessMedium,
                ),
            )
        }
        previousImportant = important
    }

    IconButton(
        onClick = {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            onToggle()
        },
        modifier = modifier.size(44.dp),
    ) {
        Icon(
            painter = painterResource(
                if (important) R.drawable.ic_star else R.drawable.ic_star_outline,
            ),
            contentDescription = if (important) "取消重要" else "标为重要",
            tint = if (important) ImportantAmber else MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier
                .size(20.dp)
                .graphicsLayer(
                    scaleX = scaleAnim.value,
                    scaleY = scaleAnim.value,
                ),
        )
    }
}

@OptIn(ExperimentalLayoutApi::class, ExperimentalFoundationApi::class)
@Composable
fun TaskCardShell(
    title: String,
    completed: Boolean,
    important: Boolean,
    checkContentDescription: String,
    onToggleComplete: () -> Unit,
    onToggleImportant: () -> Unit,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    onLongClick: (() -> Unit)? = null,
    hasMeta: Boolean = true,
    selectionMode: Boolean = false,
    isSelected: Boolean = false,
    onToggleSelection: (() -> Unit)? = null,
    trailingControls: (@Composable RowScope.() -> Unit)? = null,
    metaContent: (@Composable FlowRowScope.() -> Unit)? = null,
) {
    val contentAlpha by animateFloatAsState(
        targetValue = if (completed) 0.72f else 1f,
        animationSpec = tween(durationMillis = 200),
        label = "taskCardAlpha",
    )

    val clickModifier = if (selectionMode) {
        Modifier.clickable { onToggleSelection?.invoke() }
    } else if (onLongClick != null) {
        Modifier.combinedClickable(onClick = onClick, onLongClick = onLongClick)
    } else {
        Modifier.clickable(onClick = onClick)
    }

    val cardColor = if (selectionMode && isSelected) {
        MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.28f)
    } else {
        MaterialTheme.colorScheme.surface
    }
    val borderColor = if (selectionMode && isSelected) {
        MaterialTheme.colorScheme.primary.copy(alpha = 0.72f)
    } else {
        MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.68f)
    }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = cardColor,
        tonalElevation = 0.dp,
        shadowElevation = 0.dp,
        border = BorderStroke(
            width = if (selectionMode && isSelected) 1.5.dp else 1.dp,
            color = borderColor,
        ),
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .then(clickModifier),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (selectionMode) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier.size(44.dp),
                ) {
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(22.dp)
                            .clip(CircleShape)
                            .background(
                                if (isSelected) {
                                    MaterialTheme.colorScheme.primary
                                } else {
                                    Color.Transparent
                                },
                            )
                            .let { base ->
                                if (isSelected) {
                                    base
                                } else {
                                    base.padding(0.dp)
                                }
                            },
                    ) {
                        if (isSelected) {
                            Icon(
                                painter = painterResource(R.drawable.ic_check),
                                contentDescription = "已选中",
                                tint = MaterialTheme.colorScheme.onPrimary,
                                modifier = Modifier.size(14.dp),
                            )
                        } else {
                            Surface(
                                shape = CircleShape,
                                color = Color.Transparent,
                                border = BorderStroke(
                                    1.75.dp,
                                    MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.55f),
                                ),
                                modifier = Modifier.size(22.dp),
                            ) {}
                        }
                    }
                }
            } else {
                AnimatedTaskCheckbox(
                    checked = completed,
                    onToggle = onToggleComplete,
                    contentDescription = checkContentDescription,
                )
            }

            Column(
                modifier = Modifier
                    .weight(1f)
                    .padding(horizontal = 4.dp, vertical = 6.dp)
                    .alpha(contentAlpha),
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Text(
                    text = title,
                    style = MaterialTheme.typography.bodyLarge.copy(
                        fontWeight = FontWeight.Medium,
                        textDecoration = if (completed) TextDecoration.LineThrough else TextDecoration.None,
                    ),
                    color = if (completed) {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    } else {
                        MaterialTheme.colorScheme.onSurface
                    },
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )

                if (hasMeta && metaContent != null) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                        content = metaContent,
                    )
                }
            }

            if (!selectionMode && trailingControls != null) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    content = trailingControls,
                )
            }

            if (!selectionMode) {
                AnimatedStarButton(
                    important = important,
                    onToggle = onToggleImportant,
                )
            }
        }
    }
}

@Composable
fun TaskTagChip(
    tag: String,
    dotColor: Color,
    onClick: (() -> Unit)? = null,
) {
    Surface(
        shape = RoundedCornerShape(999.dp),
        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.72f),
        modifier = if (onClick != null) {
            Modifier
                .clip(RoundedCornerShape(999.dp))
                .clickable(onClick = onClick)
        } else {
            Modifier
        },
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(CircleShape)
                    .background(dotColor),
            )
            Text(
                text = "#$tag",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
fun CompletedSectionToggleHeader(
    count: Int,
    expanded: Boolean,
    onToggle: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val rotation by animateFloatAsState(
        targetValue = if (expanded) 90f else 0f,
        animationSpec = tween(durationMillis = 180),
        label = "completedChevron",
    )

    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .clickable(onClick = onToggle)
            .padding(horizontal = 4.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(
            painter = painterResource(R.drawable.ic_chevron_right),
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier
                .size(16.dp)
                .graphicsLayer(rotationZ = rotation),
        )
        Text(
            text = "已完成",
            style = MaterialTheme.typography.titleSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Surface(
            shape = CircleShape,
            color = MaterialTheme.colorScheme.surfaceVariant,
        ) {
            Text(
                text = "$count",
                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
            )
        }
        Spacer(Modifier.weight(1f))
    }
}

internal fun hasPersonalTaskMeta(
    displayedStatus: TodoStatus,
    hasDue: Boolean,
    hasReminder: Boolean,
    hasRecurrence: Boolean,
    hasListTitle: Boolean,
    hasNote: Boolean,
    checklistTotal: Int,
    attachmentCount: Int,
    safeLinkCount: Int,
    hasTags: Boolean,
    hasDeferredError: Boolean,
): Boolean =
    displayedStatus.secondaryStatusLabel != null ||
        hasDue ||
        hasReminder ||
        hasRecurrence ||
        hasListTitle ||
        hasNote ||
        checklistTotal > 0 ||
        attachmentCount > 0 ||
        safeLinkCount > 0 ||
        hasTags ||
        hasDeferredError

@Composable
fun TaskStatusBadge(
    status: TodoStatus,
    modifier: Modifier = Modifier,
    testTag: String = "task_status_badge_${status.wireValue}",
) {
    val label = status.secondaryStatusLabel ?: return
    val isDark = MaterialTheme.colorScheme.background.luminance() < 0.5f
    val (iconRes, foreground, background) = when (status) {
        TodoStatus.IN_PROGRESS -> Triple(
            R.drawable.ic_status_in_progress,
            if (isDark) Color(0xFF93C5FD) else Color(0xFF1D4ED8),
            if (isDark) Color(0xFF60A5FA).copy(alpha = 0.18f) else Color(0xFF2563EB).copy(alpha = 0.12f),
        )
        TodoStatus.WAITING_ON_OTHERS -> Triple(
            R.drawable.ic_status_waiting,
            if (isDark) Color(0xFFFCD34D) else Color(0xFFB45309),
            if (isDark) Color(0xFFFBBF24).copy(alpha = 0.18f) else Color(0xFFF59E0B).copy(alpha = 0.15f),
        )
        TodoStatus.DEFERRED -> Triple(
            R.drawable.ic_status_deferred,
            MaterialTheme.colorScheme.onSurfaceVariant,
            MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = if (isDark) 0.18f else 0.12f),
        )
        TodoStatus.NOT_STARTED, TodoStatus.COMPLETED -> return
    }

    Surface(
        shape = RoundedCornerShape(999.dp),
        color = background,
        modifier = modifier
            .testTag(testTag)
            .semantics(mergeDescendants = true) {
                contentDescription = "状态：$label"
            },
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(3.dp),
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
        ) {
            Icon(
                painter = painterResource(iconRes),
                contentDescription = null,
                tint = foreground,
                modifier = Modifier.size(11.dp),
            )
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                color = foreground,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}
