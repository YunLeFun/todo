package `fun`.yunle.todo.ui

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitLongPressOrCancellation
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.data.model.ListSidebar
import `fun`.yunle.todo.data.model.SidebarDrop
import `fun`.yunle.todo.data.model.SidebarItem
import `fun`.yunle.todo.data.model.SidebarTarget

internal val sidebarGripWidth = 40.dp

internal class SidebarDragState(val layout: ListSidebar, val scroll: LazyListState) {
    var source by mutableStateOf<SidebarItem?>(null)
    var drop by mutableStateOf<SidebarDrop?>(null)
    var pointerY = Float.NaN

    private fun rowAt(y: Float) = scroll.layoutInfo.let { info ->
        if (y < 0f || y >= info.viewportSize.height) return@let null
        val offset = y + info.viewportStartOffset
        info.visibleItemsInfo.firstOrNull { offset >= it.offset && offset < it.offset + it.size }
    }

    fun itemAt(y: Float): SidebarItem? = (rowAt(y)?.key as? String)?.let(SidebarItem::fromKey)

    fun update(y: Float) {
        pointerY = y
        val row = rowAt(y)
        val hover = (row?.key as? String)?.let(SidebarItem::fromKey)
        val item = source
        drop = if (item != null && hover != null && row.size > 0) {
            val fraction = (y + scroll.layoutInfo.viewportStartOffset - row.offset) / row.size
            layout.drop(item, hover, fraction)
        } else {
            null
        }
    }

    fun reset() {
        source = null
        pointerY = Float.NaN
        drop = null
    }
}

// Track the gesture on the viewport, not the source cell. Scrolling may recycle the source.
@Composable
internal fun Modifier.sidebarDrags(
    state: SidebarDragState,
    inset: Dp,
    enabled: Boolean,
    uid: String,
    onMove: (SidebarItem, SidebarTarget, String) -> Boolean,
): Modifier {
    val layoutDirection = LocalLayoutDirection.current
    val haptic = LocalHapticFeedback.current
    val latestMove by rememberUpdatedState(onMove)
    val edge = with(LocalDensity.current) { 40.dp.toPx() }
    LaunchedEffect(state, state.source) {
        while (state.source != null) {
            withFrameNanos { }
            val height = state.scroll.layoutInfo.viewportSize.height
            val distance = when {
                state.pointerY < edge -> state.pointerY - edge
                state.pointerY > height - edge -> state.pointerY - height + edge
                else -> 0f
            }
            if (distance != 0f && state.scroll.scrollBy(distance.coerceIn(-edge, edge) * 0.18f) != 0f) {
                state.update(state.pointerY)
            }
        }
    }
    if (!enabled) return this
    return pointerInput(state, inset, uid, layoutDirection) {
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            val item = state.itemAt(down.position.y) ?: return@awaitEachGesture
            val x = if (layoutDirection == LayoutDirection.Ltr) down.position.x else size.width - down.position.x
            val onGrip = x in inset.toPx()..(inset + sidebarGripWidth).toPx()
            if (!onGrip) {
                // Keep long press on a list available for its existing management dialog.
                if (item !is SidebarItem.Group || x > size.width - (inset + 48.dp).toPx()) return@awaitEachGesture
                // The header's clickable consumes the initial down during the main pass.
                // Start long-press tracking after that pass so it observes subsequent motion.
                awaitPointerEvent(PointerEventPass.Main)
                awaitLongPressOrCancellation(down.id) ?: return@awaitEachGesture
                state.source = item
                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
            } else {
                down.consume()
            }
            try {
                while (true) {
                    val event = awaitPointerEvent(PointerEventPass.Initial)
                    val pointer = event.changes.singleOrNull()?.takeIf { it.id == down.id } ?: break
                    if (pointer.isConsumed) break
                    pointer.consume()
                    val position = pointer.position
                    if (state.source == null) {
                        if (!pointer.pressed) break
                        if ((position - down.position).getDistance() < viewConfiguration.touchSlop) continue
                        state.source = item
                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                    }
                    if (position.x in 0f..size.width.toFloat()) {
                        state.update(position.y)
                    } else {
                        state.pointerY = Float.NaN
                        state.drop = null
                    }
                    if (!pointer.pressed) {
                        val destination = state.drop?.target
                        if (destination != null && latestMove(item, destination, uid)) {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        }
                        break
                    }
                }
            } finally {
                state.reset()
            }
        }
    }
}
