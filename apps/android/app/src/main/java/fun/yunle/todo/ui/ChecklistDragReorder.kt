package `fun`.yunle.todo.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex

internal class ChecklistDragReorderState(
    private val haptic: HapticFeedback,
    private val spacingPx: Float,
    private val defaultRowHeightPx: Float,
) {
    var draggingKey by mutableStateOf<String?>(null)
        private set
    var dragOffsetY by mutableFloatStateOf(0f)
        private set
    private val rowHeights = mutableStateMapOf<String, Int>()

    fun isDragging(key: String): Boolean = draggingKey == key

    fun recordHeight(key: String, heightPx: Int) {
        rowHeights[key] = heightPx
    }

    fun start(key: String, itemCount: Int) {
        if (itemCount <= 1) return
        draggingKey = key
        dragOffsetY = 0f
        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
    }

    fun drag(
        key: String,
        deltaY: Float,
        currentKeys: () -> List<String>,
        onSwap: (key: String, delta: Int) -> Boolean,
    ) {
        if (draggingKey != key) return
        dragOffsetY += deltaY
        var movedAny = false
        while (true) {
            val keys = currentKeys()
            val currentIdx = keys.indexOf(key)
            if (currentIdx == -1) break
            if (dragOffsetY > 0f && currentIdx < keys.lastIndex) {
                val nextKey = keys[currentIdx + 1]
                val nextSpan = (rowHeights[nextKey]?.toFloat() ?: defaultRowHeightPx) + spacingPx
                if (dragOffsetY > nextSpan / 2f && onSwap(key, +1)) {
                    dragOffsetY -= nextSpan
                    movedAny = true
                    continue
                }
            } else if (dragOffsetY < 0f && currentIdx > 0) {
                val prevKey = keys[currentIdx - 1]
                val prevSpan = (rowHeights[prevKey]?.toFloat() ?: defaultRowHeightPx) + spacingPx
                if (dragOffsetY < -prevSpan / 2f && onSwap(key, -1)) {
                    dragOffsetY += prevSpan
                    movedAny = true
                    continue
                }
            }
            break
        }
        if (movedAny) {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        }
    }

    fun end() {
        draggingKey = null
        dragOffsetY = 0f
    }
}

@Composable
internal fun rememberChecklistDragReorderState(
    scopeKey: Any,
    spacing: Dp = 0.dp,
    defaultRowHeightPx: Float = 96f,
): ChecklistDragReorderState {
    val haptic = LocalHapticFeedback.current
    val spacingPx = with(LocalDensity.current) { spacing.toPx() }
    return remember(scopeKey, haptic, spacingPx, defaultRowHeightPx) {
        ChecklistDragReorderState(
            haptic = haptic,
            spacingPx = spacingPx,
            defaultRowHeightPx = defaultRowHeightPx,
        )
    }
}

internal fun Modifier.checklistReorderContainer(
    state: ChecklistDragReorderState,
    rowKey: String,
    draggingContainerColor: Color,
    shadowElevationPx: Float = 10f,
): Modifier {
    val isDragging = state.isDragging(rowKey)
    return this
        .zIndex(if (isDragging) 1f else 0f)
        .onGloballyPositioned { coords ->
            state.recordHeight(rowKey, coords.size.height)
        }
        .graphicsLayer {
            translationY = if (isDragging) state.dragOffsetY else 0f
            shadowElevation = if (isDragging) shadowElevationPx else 0f
            scaleX = if (isDragging) 1.02f else 1f
            scaleY = if (isDragging) 1.02f else 1f
        }
        .background(
            color = if (isDragging) draggingContainerColor else Color.Transparent,
            shape = RoundedCornerShape(8.dp),
        )
}

internal fun Modifier.checklistLongPressReorder(
    enabled: Boolean,
    state: ChecklistDragReorderState,
    rowKey: String,
    currentKeys: () -> List<String>,
    onSwap: (String, Int) -> Boolean,
    onDragEnd: () -> Unit = {},
): Modifier {
    if (!enabled) return this
    return this.pointerInput(state, rowKey) {
        detectDragGesturesAfterLongPress(
            onDragStart = {
                state.start(rowKey, currentKeys().size)
            },
            onDrag = { change, dragAmount ->
                if (!state.isDragging(rowKey)) return@detectDragGesturesAfterLongPress
                change.consume()
                state.drag(rowKey, dragAmount.y, currentKeys, onSwap)
            },
            onDragEnd = {
                state.end()
                onDragEnd()
            },
            onDragCancel = {
                state.end()
                onDragEnd()
            },
        )
    }
}

internal fun Modifier.checklistHandleReorder(
    enabled: Boolean,
    state: ChecklistDragReorderState,
    rowKey: String,
    currentKeys: () -> List<String>,
    onSwap: (String, Int) -> Boolean,
    onDragEnd: () -> Unit = {},
): Modifier {
    if (!enabled) return this
    return this.pointerInput(state, rowKey) {
        detectDragGestures(
            onDragStart = {
                state.start(rowKey, currentKeys().size)
            },
            onDrag = { change, dragAmount ->
                if (!state.isDragging(rowKey)) return@detectDragGestures
                change.consume()
                state.drag(rowKey, dragAmount.y, currentKeys, onSwap)
            },
            onDragEnd = {
                state.end()
                onDragEnd()
            },
            onDragCancel = {
                state.end()
                onDragEnd()
            },
        )
    }
}
