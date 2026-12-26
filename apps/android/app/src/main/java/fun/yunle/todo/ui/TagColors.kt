package `fun`.yunle.todo.ui

import android.content.SharedPreferences
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.data.model.TodoTagHelper

internal class TagColors(private val prefs: SharedPreferences) {
    private val colors = mutableStateMapOf<String, Int>().apply {
        prefs.all.forEach { (key, value) ->
            if (value is Int && value in TodoTagHelper.PRESETS.indices) put(key, value)
        }
    }

    fun selectionForKey(key: String) = colors[key] ?: -1

    fun select(tag: String, index: Int) {
        if (index != -1 && index !in TodoTagHelper.PRESETS.indices) return
        val key = TodoTagHelper.tagKey(tag)
        if (selectionForKey(key) == index) return
        if (index < 0) {
            colors.remove(key)
            prefs.edit().remove(key).apply()
        } else {
            colors[key] = index
            prefs.edit().putInt(key, index).apply()
        }
    }
}

private val LocalTagColors = compositionLocalOf<TagColors?> { null }

@Composable
fun ProvideTagColors(uid: String, content: @Composable () -> Unit) {
    val context = LocalContext.current
    val colors = remember(uid, context) {
        TagColors(context.getSharedPreferences("tagColors.v1." + android.net.Uri.encode(uid), 0))
    }
    CompositionLocalProvider(LocalTagColors provides colors, content = content)
}

@Composable
private fun selectedTagColor(tag: String): Int {
    val colors = LocalTagColors.current
    val selection by remember(colors, tag) {
        val key = TodoTagHelper.tagKey(tag)
        derivedStateOf { colors?.selectionForKey(key) ?: -1 }
    }
    return selection
}

@Composable
fun tagAccent(tag: String, selection: Int = selectedTagColor(tag)): Color =
    remember(tag, selection) { Color(TodoTagHelper.accentColorHex(tag, selection)) }

@Composable
fun EditableTagChip(tag: String, onRemove: () -> Unit) {
    val colors = LocalTagColors.current
    var expanded by remember(colors, tag) { mutableStateOf(false) }
    val preset = tag in TodoTagHelper.PRESETS
    val selection = selectedTagColor(tag)
    val accent = tagAccent(tag, selection)
    Box {
        FilterChip(
            selected = true,
            onClick = { if (preset) onRemove() else expanded = true },
            leadingIcon = { Box(Modifier.size(8.dp).background(accent, CircleShape)) },
            label = { Text("#$tag") },
            trailingIcon = {
                Text("×", Modifier.clickable(onClick = onRemove)
                    .semantics { contentDescription = "移除标签 $tag" }.padding(6.dp))
            },
        )
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            listOf("自动", "红色", "橙色", "黄色", "绿色", "蓝色", "紫色").forEachIndexed { i, name ->
                val index = i - 1
                DropdownMenuItem(
                    text = { Text(name) },
                    leadingIcon = {
                        val dot = Color(TodoTagHelper.accentColorHex(tag, index))
                        Box(Modifier.size(12.dp).background(dot, CircleShape))
                    },
                    trailingIcon = { if (selection == index) Text("✓") },
                    onClick = {
                        colors?.select(tag, index)
                        expanded = false
                    },
                )
            }
        }
    }
}
